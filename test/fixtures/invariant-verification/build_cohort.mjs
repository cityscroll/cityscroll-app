import { INVARIANT_CHECK_SCHEMA } from "../../../tools/validate_invariant_check.mjs";

const BASE = "a".repeat(40);
const TESTED = "b".repeat(40);
const TESTED_LATER = "c".repeat(40);

function envelope(changeKey, rules, overrides = {}) {
  return {
    schema: INVARIANT_CHECK_SCHEMA,
    run_id: `run-${changeKey}`,
    base_sha: BASE,
    tested_sha: TESTED,
    change_key: changeKey,
    eligible: true,
    no_rule_reason: null,
    rules,
    timings: {
      elapsed_ms: 100,
      cpu_ms: null,
      ci_incremental_ms: 10,
      exploration_ms: 0,
      agent_usage: null,
    },
    reviewer: { status: "pending" },
    ...overrides,
  };
}

function passedRule(ruleId, method, extras = {}) {
  const coverage = method === "property_test"
    ? { cases: 24, seed: "fixture-seed-1", dimensions: ["identifier"] }
    : { domain: "finite fixture classes", enumerated_cases: 8 };
  return {
    rule_id: ruleId,
    statement: "A normalized identifier matches only the same record.",
    source_locator: "docs/invariant-verification.md",
    conditions: ["synthetic fixture domain"],
    method,
    method_reason: "Finite public fixture classes are enumerated against real code.",
    tool: { name: "node:test", version: "22.23.3" },
    coverage,
    status: "passed",
    positive_controls: [
      { name: "reachable-match", outcome: "passed", trace: "Exact fixture record returned." },
    ],
    break_controls: [
      {
        name: "drop-equality",
        mutation: "Removed the equality guard in a disposable worktree.",
        outcome: "failed_as_expected",
        exit_code: 1,
        restored_rerun: "passed",
        worktree_clean: true,
      },
    ],
    unknowns: ["Synthetic fixtures do not establish publisher completeness."],
    test_locator: { path: "test/invariant_check_rollup.test.mjs", assertion: ruleId },
    found_first: [],
    also_covers: [],
    ...extras,
  };
}

function found(defectId, rootCauseId, extra = {}) {
  return {
    defect_id: defectId,
    root_cause_id: rootCauseId,
    summary: `Confirmed fixture defect ${defectId}.`,
    unmutated_repro: true,
    ...extra,
  };
}

function known(defectId, rootCauseId, sourceKind, extra = {}) {
  return {
    defect_id: defectId,
    root_cause_id: rootCauseId,
    summary: `Known fixture coverage ${defectId}.`,
    source_kind: sourceKind,
    ...extra,
  };
}

export function buildCohort() {
  const cleanNew = envelope("chg-clean-new", [
    passedRule("rule.clean-new", "bounded_check", {
      found_first: [found("defect-new", "root-new")],
    }),
  ]);
  const fixed = envelope("chg-fixed", [
    passedRule("rule.fixed", "property_test", {
      found_first: [found("defect-fixed", "root-fixed", { fixed: true })],
    }),
  ]);
  const sharedA = envelope("chg-shared-a", [
    passedRule("rule.shared-a", "bounded_check", {
      found_first: [found("defect-shared-a", "root-shared")],
    }),
  ]);
  const sharedB = envelope("chg-shared-b", [
    passedRule("rule.shared-b", "bounded_check", {
      found_first: [found("defect-shared-b", "root-shared")],
    }),
  ]);
  const baselineA = envelope("chg-baseline-a", [
    passedRule("rule.baseline-a", "bounded_check", {
      found_first: [found("defect-baseline", "root-baseline")],
    }),
  ]);
  const baselineB = envelope("chg-baseline-b", [
    passedRule("rule.baseline-b", "bounded_check", {
      also_covers: [known("defect-baseline", "root-baseline", "ordinary_test_named", { baseline_caught: true })],
    }),
  ]);
  const preknown = envelope("chg-preknown", [
    passedRule("rule.preknown", "bounded_check", {
      also_covers: [known("defect-preknown", "root-preknown", "pre_known")],
    }),
  ]);
  const historical = envelope("chg-historical", [
    passedRule("rule.historical", "bounded_check", {
      also_covers: [known("defect-historical", "root-historical", "historical_replay")],
    }),
  ]);
  const retryEarly = envelope("chg-retry", [
    passedRule("rule.retry", "bounded_check", {
      found_first: [found("defect-stale", "root-stale")],
    }),
  ], { run_id: "run-chg-retry-early" });
  const retryLate = envelope("chg-retry", [
    passedRule("rule.retry", "bounded_check", {
      found_first: [found("defect-retry", "root-retry")],
    }),
  ], { run_id: "run-chg-retry-late", tested_sha: TESTED_LATER });
  const falseAlarm = envelope("chg-false-alarm", [
    {
      ...passedRule("rule.false-alarm", "bounded_check", {
        also_covers: [known("defect-false", "root-false", "false_alarm", { false_alarm: true })],
      }),
      status: "counterexample",
      break_controls: [],
    },
  ]);
  const modelOnly = envelope("chg-model-only", [
    {
      rule_id: "rule.model-only",
      statement: "A model-only counterexample is not a real-code confirmation.",
      source_locator: "docs/invariant-verification.md",
      conditions: ["model explored, real code not replayed"],
      method: "spec_check",
      method_reason: "The state model found a lead that was not replayed on real code.",
      tool: { name: "node-bfs-explorer", version: "1.0.0" },
      coverage: {
        state_bounds: { writers: 1, readers: 1 },
        explored_states: 8,
        complete: true,
        trace_corpus: 0,
      },
      status: "counterexample",
      unknowns: ["Unreplayed model leads are not product defects."],
      test_locator: { scratch_only: true, reason: "Model lead kept outside the retained suite." },
      found_first: [],
      also_covers: [known("defect-model", "root-model", "model_only_unreplayed")],
    },
  ]);
  const counterexample = envelope("chg-counterexample", [
    {
      ...passedRule("rule.counterexample", "bounded_check", {
        found_first: [found("defect-counter", "root-counter")],
      }),
      status: "counterexample",
      break_controls: [],
    },
  ]);
  const inconclusive = envelope("chg-inconclusive", [
    {
      rule_id: "rule.inconclusive",
      statement: "An unsettled policy stays inconclusive.",
      source_locator: "docs/invariant-verification.md",
      conditions: ["policy unresolved"],
      method: "spec_check",
      method_reason: "Exploration stopped before a settled rule could be claimed.",
      tool: { name: "node-bfs-explorer", version: "1.0.0" },
      coverage: {
        state_bounds: "single host",
        explored_states: 4,
        complete: false,
        truncation_reason: "policy_unresolved",
        trace_corpus: 1,
      },
      status: "inconclusive",
      unknowns: ["policy_unresolved: the contract does not yet say which writer wins."],
      test_locator: { scratch_only: true, reason: "No retained assertion while policy is unsettled." },
      found_first: [],
      also_covers: [],
    },
  ]);
  const blocked = envelope("chg-blocked", [
    {
      rule_id: "rule.blocked",
      statement: "The check cannot run without its oracle input.",
      source_locator: "docs/invariant-verification.md",
      conditions: ["oracle input absent"],
      method: "blocked",
      method_reason: "The required fixture input is not available.",
      coverage: { blocker: "Oracle input is not in the public fixture set." },
      status: "blocked",
      unknowns: ["No result is claimed while the oracle input is absent."],
      test_locator: { scratch_only: true, reason: "Blocked before a retained check could run." },
      found_first: [],
      also_covers: [],
    },
  ]);
  const excluded = envelope("chg-excluded", [
    {
      rule_id: "rule.excluded",
      statement: "This change does not affect a correctness rule.",
      source_locator: "docs/invariant-verification.md",
      conditions: ["cosmetic copy only"],
      method: "no_rule",
      method_reason: "Cosmetic copy edit with no correctness rule.",
      status: "not_applicable",
      unknowns: ["Ineligible changes are outside verification yield."],
      found_first: [],
      also_covers: [],
    },
  ], {
    eligible: false,
    no_rule_reason: "Cosmetic copy edit with no correctness rule.",
  });
  const duplicateIds = envelope("chg-duplicate-ids", [
    passedRule("rule.duplicate-ids", "bounded_check", {
      found_first: [
        found("defect-dup", "root-dup-a"),
        found("defect-dup", "root-dup-b"),
      ],
    }),
  ]);
  const evidenceClass = envelope("chg-evidence-class", [
    {
      ...passedRule("rule.evidence-class", "bounded_check"),
      method: "deployed_live",
    },
  ]);

  return {
    schema: "cityscroll.invariant_check_cohort.v1",
    cohort_id: "fixture-attribution-cohort",
    changes: [
      { change_key: "chg-clean-new", receipts: [cleanNew] },
      { change_key: "chg-fixed", receipts: [fixed] },
      { change_key: "chg-shared-b", receipts: [sharedB] },
      { change_key: "chg-shared-a", receipts: [sharedA] },
      { change_key: "chg-baseline-b", receipts: [baselineB] },
      { change_key: "chg-baseline-a", receipts: [baselineA] },
      { change_key: "chg-preknown", receipts: [preknown] },
      { change_key: "chg-historical", receipts: [historical] },
      { change_key: "chg-retry", receipts: [retryLate, retryEarly] },
      { change_key: "chg-false-alarm", receipts: [falseAlarm] },
      { change_key: "chg-model-only", receipts: [modelOnly] },
      { change_key: "chg-counterexample", receipts: [counterexample] },
      { change_key: "chg-inconclusive", receipts: [inconclusive] },
      { change_key: "chg-blocked", receipts: [blocked] },
      { change_key: "chg-excluded", receipts: [excluded] },
      { change_key: "chg-missing" },
      { change_key: "chg-duplicate-ids", receipts: [duplicateIds] },
      { change_key: "chg-evidence-class", receipts: [evidenceClass] },
    ],
  };
}
