#!/usr/bin/env node

/**
 * Deterministic rollup for validated `cityscroll.invariant_check.v1` receipts.
 *
 * Every count is derived from the cohort document and from receipts that pass
 * `tools/validate_invariant_check.mjs`. Prose summaries are not inputs.
 * Retries collapse to one canonical receipt per change. Shared root causes
 * collapse to one defect. Missing usage and cost stay null.
 *
 * Usage:
 *   node tools/rollup_invariant_checks.mjs <cohort.json>
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  VERIFICATION_METHODS,
  validateInvariantCheckReceipt,
} from "./validate_invariant_check.mjs";

export const ROLLUP_SCHEMA = "cityscroll.invariant_check_rollup.v1";
export const COHORT_SCHEMA = "cityscroll.invariant_check_cohort.v1";

const KNOWN_SOURCE_KINDS = new Set([
  "historical_replay",
  "known_bug",
  "pre_known",
  "review_named",
  "task_brief_named",
  "ordinary_test_named",
]);

const LIMITATIONS = Object.freeze([
  "Counts come only from validated receipts in this cohort.",
  "Retries collapse to one canonical receipt per change, ordered by tested revision and run id.",
  "Shared root causes count once. A first-found claim withdrawn by an already-known or baseline-caught report is not yield.",
  "This rollup does not establish live publisher truth, municipal law, service availability, or source completeness.",
  "Verification methods are not integration-evidence classes.",
  "Uninstrumented usage and cost stay null. A partial sum is not reported as a total.",
  "The rollup is advisory. It does not add a blocking merge gate.",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function emptyMethods() {
  return Object.fromEntries(VERIFICATION_METHODS.map((method) => [method, 0]));
}

function rootIdOf(entry) {
  return entry.root_cause_id || entry.defect_id;
}

function isFalseAlarm(entry) {
  return entry.false_alarm === true
    || entry.disposition === "false_alarm"
    || entry.source_kind === "false_alarm";
}

function isModelOnly(entry) {
  return entry.source_kind === "model_only_unreplayed"
    || entry.model_only === true
    || entry.real_code_replayed === false;
}

function isKnown(entry) {
  return entry.baseline_caught === true || KNOWN_SOURCE_KINDS.has(entry.source_kind);
}

function isQualifyingFound(entry) {
  return entry.bucket === "found_first"
    && entry.unmutated_repro === true
    && entry.baseline_caught !== true
    && !isFalseAlarm(entry)
    && !isModelOnly(entry)
    && !isKnown(entry)
    && entry.source_kind !== "mutation_control";
}

function isFixed(entry) {
  return entry.fixed === true || entry.disposition === "fixed";
}

function privacyErrors(value) {
  const result = validateInvariantCheckReceipt(value);
  return result.errors.filter((error) =>
    error.includes("private-boundary violation") || error.includes("forbidden private field")
  );
}

function ratio(numerator, denominator) {
  if (denominator === 0) {
    return { numerator, denominator: null };
  }
  return { numerator, denominator };
}

function sumRequired(receipts, key) {
  if (receipts.length === 0) return null;
  let sum = 0;
  for (const receipt of receipts) {
    const value = receipt.timings?.[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    sum += value;
  }
  return sum;
}

function sumOptional(receipts, key) {
  if (receipts.length === 0) return null;
  let sum = 0;
  for (const receipt of receipts) {
    const value = receipt.timings?.[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    sum += value;
  }
  return sum;
}

function sumAgentUsage(receipts) {
  if (receipts.length === 0) return null;
  const values = receipts.map((receipt) => {
    const usage = receipt.timings?.agent_usage;
    return usage === undefined ? null : usage;
  });
  if (values.some((value) => value === null)) return null;
  const metric = values[0].metric;
  const source = values[0].source;
  if (values.some((value) => value.metric !== metric || value.source !== source)) return null;
  let total = 0;
  for (const value of values) total += value.value;
  return { metric, value: total, source };
}

function dispositionOf(receipt) {
  if (receipt.eligible !== true) return "excluded";
  const rules = Array.isArray(receipt.rules) ? receipt.rules : [];
  if (rules.some((rule) => rule.status === "counterexample")) return "counterexample";
  if (rules.some((rule) => rule.status === "inconclusive")) return "inconclusive";
  if (rules.some((rule) => rule.status === "passed")) return "clean";
  if (rules.some((rule) => rule.method === "blocked" || rule.status === "blocked")) return "blocked";
  return "unassessed";
}

function selectCanonical(receipts) {
  const groups = new Map();
  for (const receipt of receipts) {
    const key = `${receipt.tested_sha}\n${receipt.run_id}`;
    const encoded = stableStringify(receipt);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { receipt, encoded });
    } else if (group.encoded !== encoded) {
      return { conflict: true };
    }
  }
  const unique = [...groups.values()].map((group) => group.receipt);
  unique.sort((left, right) => {
    if (left.tested_sha !== right.tested_sha) return left.tested_sha < right.tested_sha ? -1 : 1;
    if (left.run_id !== right.run_id) return left.run_id < right.run_id ? -1 : 1;
    return 0;
  });
  return {
    conflict: false,
    canonical: unique[unique.length - 1],
    retryCount: unique.length - 1,
  };
}

function classifyRoots(reportsByRoot) {
  const roots = [];
  const attribution = {
    new_first_confirmed: 0,
    new_first_fixed: 0,
    marginal_confirmed: 0,
    already_known: 0,
    false_alarms: 0,
    open_defects: 0,
    historical_replays: 0,
    model_only_counterexamples: 0,
    baseline_overlap: 0,
    duplicate_root_reports: 0,
  };

  for (const rootCauseId of [...reportsByRoot.keys()].sort()) {
    const reports = reportsByRoot.get(rootCauseId);
    const found = reports.filter(isQualifyingFound);
    const known = reports.filter(isKnown);
    const historical = reports.some((entry) => entry.source_kind === "historical_replay");
    const foundChanges = new Set(found.map((entry) => entry.change_key));
    if (foundChanges.size > 1) attribution.duplicate_root_reports += foundChanges.size - 1;

    let rootClass;
    let fixed = false;
    if (found.length > 0 && known.length > 0) {
      rootClass = "already_known";
      attribution.already_known += 1;
      if (known.some((entry) => entry.baseline_caught === true)) attribution.baseline_overlap += 1;
    } else if (found.length > 0) {
      rootClass = "new_first_confirmed";
      fixed = reports.some(isFixed);
      attribution.new_first_confirmed += 1;
      if (fixed) attribution.new_first_fixed += 1;
      else {
        attribution.marginal_confirmed += 1;
        attribution.open_defects += 1;
      }
    } else if (reports.some(isFalseAlarm)) {
      rootClass = "false_alarm";
      attribution.false_alarms += 1;
    } else if (known.length > 0) {
      rootClass = "already_known";
      attribution.already_known += 1;
      if (known.some((entry) => entry.baseline_caught === true)) attribution.baseline_overlap += 1;
    } else if (reports.some(isModelOnly)) {
      rootClass = "model_only_counterexample";
      attribution.model_only_counterexamples += 1;
    } else {
      continue;
    }
    if (historical) attribution.historical_replays += 1;
    roots.push({
      root_cause_id: rootCauseId,
      class: rootClass,
      fixed,
    });
  }

  return { attribution, roots };
}

function rejected(cohortId, errors) {
  return {
    ok: false,
    schema: ROLLUP_SCHEMA,
    cohort_id: cohortId ?? null,
    errors: [...errors].sort(),
  };
}

export function rollupInvariantChecks(cohort) {
  if (!isPlainObject(cohort)) {
    return rejected(null, ["cohort: must be a JSON object"]);
  }

  const boundary = privacyErrors(cohort);
  if (boundary.length > 0) {
    return rejected(typeof cohort.cohort_id === "string" ? cohort.cohort_id : null, boundary);
  }

  const errors = [];
  if (cohort.schema !== COHORT_SCHEMA) {
    errors.push(`schema: expected "${COHORT_SCHEMA}"`);
  }
  if (typeof cohort.cohort_id !== "string" || cohort.cohort_id.trim() === "") {
    errors.push("cohort_id: required non-empty string");
  }
  if (!Array.isArray(cohort.changes)) {
    errors.push("changes: required array");
    return rejected(cohort.cohort_id ?? null, errors);
  }

  const seenChanges = new Set();
  for (let index = 0; index < cohort.changes.length; index += 1) {
    const change = cohort.changes[index];
    const prefix = `changes[${index}]`;
    if (!isPlainObject(change)) {
      errors.push(`${prefix}: must be an object`);
      continue;
    }
    if (typeof change.change_key !== "string" || change.change_key.trim() === "") {
      errors.push(`${prefix}.change_key: required non-empty string`);
    } else if (seenChanges.has(change.change_key)) {
      errors.push(`${prefix}.change_key: duplicate change_key`);
    } else {
      seenChanges.add(change.change_key);
    }
    if (change.receipts !== undefined && !Array.isArray(change.receipts)) {
      errors.push(`${prefix}.receipts: must be an array when present`);
    }
  }
  if (errors.length > 0) return rejected(cohort.cohort_id ?? null, errors);

  const methods = emptyMethods();
  const changes = {
    total: cohort.changes.length,
    eligible: 0,
    excluded: 0,
    blocked: 0,
    unassessed: 0,
    assessed: 0,
    checked: 0,
    no_rule: 0,
    clean: 0,
    inconclusive: 0,
    counterexample: 0,
  };
  const mutations = { attempts: 0, detected: 0 };
  let retryReceipts = 0;
  const canonicalReceipts = [];
  const changeRows = [];
  const reportsByRoot = new Map();
  const bareCounterexamples = [];

  const orderedChanges = [...cohort.changes].sort((left, right) =>
    left.change_key < right.change_key ? -1 : left.change_key > right.change_key ? 1 : 0
  );

  for (const change of orderedChanges) {
    const supplied = Array.isArray(change.receipts) ? change.receipts : [];
    if (supplied.length === 0) {
      changes.unassessed += 1;
      changeRows.push({
        change_key: change.change_key,
        disposition: "unassessed",
        reason: "missing_receipt",
        canonical_run_id: null,
        retry_count: 0,
      });
      continue;
    }

    const valid = [];
    let sawMismatch = false;
    for (const receipt of supplied) {
      const result = validateInvariantCheckReceipt(receipt);
      if (!result.ok) continue;
      if (receipt.change_key !== change.change_key) {
        sawMismatch = true;
        continue;
      }
      valid.push(receipt);
    }

    if (valid.length === 0) {
      changes.unassessed += 1;
      changeRows.push({
        change_key: change.change_key,
        disposition: "unassessed",
        reason: sawMismatch ? "change_key_mismatch" : "invalid_receipt",
        canonical_run_id: null,
        retry_count: 0,
      });
      continue;
    }

    const selected = selectCanonical(valid);
    if (selected.conflict) {
      changes.unassessed += 1;
      changeRows.push({
        change_key: change.change_key,
        disposition: "unassessed",
        reason: "conflicting_retry",
        canonical_run_id: null,
        retry_count: 0,
      });
      continue;
    }

    const receipt = selected.canonical;
    const disposition = dispositionOf(receipt);
    retryReceipts += selected.retryCount;
    canonicalReceipts.push(receipt);
    changes.assessed += 1;
    if (disposition === "excluded") {
      changes.excluded += 1;
      changes.no_rule += 1;
    } else {
      changes.eligible += 1;
      changes[disposition] += 1;
      if (disposition === "clean" || disposition === "inconclusive" || disposition === "counterexample") {
        changes.checked += 1;
      }
    }

    for (const rule of receipt.rules) {
      if (Object.prototype.hasOwnProperty.call(methods, rule.method)) {
        methods[rule.method] += 1;
      }
      const breaks = Array.isArray(rule.break_controls) ? rule.break_controls : [];
      mutations.attempts += breaks.length;
      mutations.detected += breaks.filter((entry) => entry.outcome === "failed_as_expected").length;

      const found = Array.isArray(rule.found_first) ? rule.found_first : [];
      const known = Array.isArray(rule.also_covers) ? rule.also_covers : [];
      const attributed = found.length + known.length;
      if (rule.status === "counterexample" && attributed === 0) {
        bareCounterexamples.push({
          root_cause_id: `rule:${change.change_key}:${rule.rule_id}`,
          class: "open_counterexample",
          fixed: false,
        });
      }
      for (const entry of found) {
        pushReport(reportsByRoot, entry, change.change_key, "found_first");
      }
      for (const entry of known) {
        pushReport(reportsByRoot, entry, change.change_key, "also_covers");
      }
    }

    changeRows.push({
      change_key: change.change_key,
      disposition,
      reason: null,
      canonical_run_id: receipt.run_id,
      retry_count: selected.retryCount,
    });
  }

  const classified = classifyRoots(reportsByRoot);
  classified.attribution.open_defects += bareCounterexamples.length;
  const roots = [...classified.roots, ...bareCounterexamples].sort((left, right) =>
    left.root_cause_id < right.root_cause_id ? -1 : left.root_cause_id > right.root_cause_id ? 1 : 0
  );

  const agentUsage = sumAgentUsage(canonicalReceipts);
  const timings = {
    elapsed_ms: sumRequired(canonicalReceipts, "elapsed_ms"),
    cpu_ms: sumOptional(canonicalReceipts, "cpu_ms"),
    ci_incremental_ms: sumOptional(canonicalReceipts, "ci_incremental_ms"),
    exploration_ms: sumOptional(canonicalReceipts, "exploration_ms"),
    agent_usage: agentUsage,
  };
  const eligibleChanges = changes.eligible;

  return {
    ok: true,
    schema: ROLLUP_SCHEMA,
    cohort_id: cohort.cohort_id,
    claims: {
      production_truth: false,
      source_completeness: false,
      formal_verification_of_repository: false,
      blocking_merge_gate: false,
    },
    limitations: [...LIMITATIONS],
    changes,
    methods,
    mutations,
    attribution: classified.attribution,
    roots,
    retries: { extra_valid_receipts: retryReceipts },
    timings,
    allowance: {
      agent_usage: agentUsage,
      allowance_log: null,
    },
    yield: {
      denominator_name: "eligible_changes",
      denominator: eligibleChanges === 0 ? null : eligibleChanges,
      new_first_confirmed: ratio(classified.attribution.new_first_confirmed, eligibleChanges),
      marginal_confirmed: ratio(classified.attribution.marginal_confirmed, eligibleChanges),
    },
    change_rows: changeRows,
  };
}

function pushReport(reportsByRoot, entry, changeKey, bucket) {
  const rootCauseId = rootIdOf(entry);
  const list = reportsByRoot.get(rootCauseId) ?? [];
  list.push({ ...entry, change_key: changeKey, bucket });
  reportsByRoot.set(rootCauseId, list);
}

function main(argv) {
  const files = argv.filter((arg) => arg !== "--json");
  if (files.length !== 1) {
    console.error("Usage: node tools/rollup_invariant_checks.mjs [--json] <cohort.json>");
    process.exit(2);
  }
  let cohort;
  try {
    cohort = JSON.parse(readFileSync(resolve(files[0]), "utf8"));
  } catch (err) {
    console.error(`parse error: ${err.message}`);
    process.exit(1);
  }
  const rollup = rollupInvariantChecks(cohort);
  const encoded = `${stableStringify(rollup)}\n`;
  if (!rollup.ok) {
    console.error(encoded);
    process.exit(1);
  }
  process.stdout.write(encoded);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
