#!/usr/bin/env node

/**
 * Zero-dependency strict validator for `cityscroll.invariant_check.v1` receipts.
 *
 * Enforces method-specific coverage requirements, positive and disposable-worktree
 * mutation (break) controls, explicit limitations, honest `found_first` vs
 * `also_covers` defect attribution, and the public/private sanitization boundary.
 *
 * Usage:
 *   node tools/validate_invariant_check.mjs <receipt.json> [<receipt2.json> ...]
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INVARIANT_CHECK_SCHEMA = "cityscroll.invariant_check.v1";

export const VERIFICATION_METHODS = Object.freeze([
  "proof",
  "spec_check",
  "bounded_check",
  "property_test",
  "no_rule",
  "blocked",
]);

export const EXECUTABLE_METHODS = new Set([
  "proof",
  "spec_check",
  "bounded_check",
  "property_test",
]);

export const RULE_STATUSES = Object.freeze([
  "passed",
  "counterexample",
  "inconclusive",
  "blocked",
  "not_applicable",
]);

export const REVIEWER_STATUSES = Object.freeze([
  "approved",
  "rejected",
  "pending",
  "not_required",
]);

// Integration-evidence classes from capabilities/evidence_classification.mjs
// must never be conflated with verification methods.
const INTEGRATION_EVIDENCE_CLASSES = new Set([
  "static_contract",
  "local_rehearsal",
  "live_unattested",
  "deployed_live",
  "agent_exercised",
  "contract_only",
  "rehearsal_only",
  "live_verified",
]);

const NON_NEW_DEFECT_SOURCE_KINDS = new Set([
  "historical_replay",
  "mutation_control",
  "known_bug",
  "pre_known",
  "model_only_unreplayed",
  "review_named",
  "task_brief_named",
  "ordinary_test_named",
]);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "schema",
  "run_id",
  "base_sha",
  "tested_sha",
  "change_key",
  "eligible",
  "no_rule_reason",
  "rules",
  "timings",
  "reviewer",
]);

const FORBIDDEN_PRIVATE_KEYS = new Set([
  "private_slug",
  "private_id",
  "register_id",
  "internal_url",
  "runner_path",
  "allowance_log",
  "allowance_remaining",
  "raw_prompt",
  "prompt_text",
  "transcript",
  "reviewer_identity",
  "reviewer_email",
  "reviewer_handle",
]);

const PRIVATE_VALUE_PATTERNS = Object.freeze([
  { label: "local POSIX home path", re: new RegExp("(?:^|[\\s\"'`(])/(?:Users|home)/[A-Za-z0-9._-]+") },
  { label: "local Windows user path", re: new RegExp("[A-Za-z]:\\\\Users\\\\[^\\s\"'`]+") },
  { label: "file:// URI", re: /\bfile:\/\//i },
  { label: "localhost or loopback URL", re: /\bhttps?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i },
  {
    label: "private network or internal-domain URL",
    re: /\bhttps?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|[a-z0-9.-]+\.(?:local|internal|ts\.net))\b/i,
  },
  { label: "private planning or internal URI", re: /\b(?:private|internal|register):\/\/|\bregister:[a-z0-9._/-]+/i },
]);

const SHA40_RE = /^[0-9a-f]{40}$/;
const WORKTREE_DIGEST_RE = /^(?:[0-9a-f]{40}|worktree:[0-9a-f]{64}|diff:[0-9a-f]{64})$/;
const OVERSTATED_PROOF_RE = /\b(?:formally proved|mathematically proved|proved all|proven bug-free|complete proof)\b/i;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

function isNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function scanPrivacyBoundaries(value, path, errors) {
  if (typeof value === "string") {
    for (const { label, re } of PRIVATE_VALUE_PATTERNS) {
      if (re.test(value)) {
        errors.push(`${path}: private-boundary violation (${label})`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanPrivacyBoundaries(item, `${path}[${index}]`, errors));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (FORBIDDEN_PRIVATE_KEYS.has(key)) {
        errors.push(`${childPath}: forbidden private field "${key}"`);
      }
      scanPrivacyBoundaries(child, childPath, errors);
    }
  }
}

function validateCoverage(rule, prefix, errors) {
  const { method, status, coverage } = rule;
  if (method === "no_rule") {
    if (coverage !== undefined && coverage !== null && !isPlainObject(coverage)) {
      errors.push(`${prefix}.coverage: must be an object when present`);
    }
    return;
  }
  if (method === "blocked") {
    if (!isPlainObject(coverage) || !isNonEmptyString(coverage.blocker)) {
      errors.push(`${prefix}.coverage.blocker: required non-empty string for blocked method`);
    }
    return;
  }
  if (!isPlainObject(coverage)) {
    errors.push(`${prefix}.coverage: required object for method "${method}"`);
    return;
  }

  if (method === "proof") {
    if (!isNonEmptyString(coverage.proved_domain)) {
      errors.push(`${prefix}.coverage.proved_domain: required non-empty string for proof`);
    }
    if (!Array.isArray(coverage.assumptions) || coverage.assumptions.length === 0 || !coverage.assumptions.every(isNonEmptyString)) {
      errors.push(`${prefix}.coverage.assumptions: required non-empty string array for proof`);
    }
    if (!isNonEmptyString(coverage.checker_outcome)) {
      errors.push(`${prefix}.coverage.checker_outcome: required non-empty string for proof`);
    }
    if (status === "passed" && coverage.checker_outcome !== "proved") {
      errors.push(`${prefix}.coverage.checker_outcome: proof with status "passed" requires checker_outcome "proved"`);
    }
    if (coverage.cases !== undefined || coverage.sampled_cases !== undefined) {
      errors.push(`${prefix}.coverage: sampled case counts cannot substantiate a proof claim`);
    }
    return;
  }

  if (method === "spec_check") {
    if (!(isNonEmptyString(coverage.state_bounds) || isPlainObject(coverage.state_bounds))) {
      errors.push(`${prefix}.coverage.state_bounds: required object or non-empty string for spec_check`);
    }
    if (status !== "blocked" && !isPositiveInt(coverage.explored_states)) {
      errors.push(`${prefix}.coverage.explored_states: required positive integer for spec_check`);
    }
    if (typeof coverage.complete !== "boolean") {
      errors.push(`${prefix}.coverage.complete: required boolean for spec_check`);
    }
    if (!isNonNegativeInt(coverage.trace_corpus)) {
      errors.push(`${prefix}.coverage.trace_corpus: required non-negative integer for spec_check`);
    }
    if (status === "passed" && coverage.complete === false && !isNonEmptyString(coverage.truncation_reason)) {
      errors.push(`${prefix}.coverage.truncation_reason: required when spec_check is incomplete`);
    }
    return;
  }

  if (method === "bounded_check") {
    if (!isNonEmptyString(coverage.domain)) {
      errors.push(`${prefix}.coverage.domain: required non-empty string for bounded_check`);
    }
    if (status !== "blocked" && !isPositiveInt(coverage.enumerated_cases)) {
      errors.push(`${prefix}.coverage.enumerated_cases: required positive integer for bounded_check`);
    }
    return;
  }

  if (method === "property_test") {
    if (status !== "blocked" && !isPositiveInt(coverage.cases)) {
      errors.push(`${prefix}.coverage.cases: required positive integer for property_test`);
    }
    const validSeed = isNonEmptyString(coverage.seed) || Number.isInteger(coverage.seed);
    if (!validSeed) {
      errors.push(`${prefix}.coverage.seed: required non-empty string or integer for property_test`);
    }
    if (!Array.isArray(coverage.dimensions) || coverage.dimensions.length === 0 || !coverage.dimensions.every(isNonEmptyString)) {
      errors.push(`${prefix}.coverage.dimensions: required non-empty string array for property_test`);
    }
  }
}

function validateControls(rule, prefix, errors) {
  const { method, status, positive_controls: pos, break_controls: brk } = rule;
  const executable = EXECUTABLE_METHODS.has(method);

  if (pos !== undefined) {
    if (!Array.isArray(pos)) {
      errors.push(`${prefix}.positive_controls: must be an array`);
    } else {
      pos.forEach((entry, idx) => {
        const p = `${prefix}.positive_controls[${idx}]`;
        if (!isPlainObject(entry)) {
          errors.push(`${p}: must be an object`);
          return;
        }
        if (!isNonEmptyString(entry.name)) errors.push(`${p}.name: required non-empty string`);
        if (!["passed", "failed", "not_run"].includes(entry.outcome)) {
          errors.push(`${p}.outcome: must be passed, failed, or not_run`);
        }
        if (!isNonEmptyString(entry.trace)) errors.push(`${p}.trace: required non-empty string`);
      });
    }
  }

  if (brk !== undefined) {
    if (!Array.isArray(brk)) {
      errors.push(`${prefix}.break_controls: must be an array`);
    } else {
      brk.forEach((entry, idx) => {
        const p = `${prefix}.break_controls[${idx}]`;
        if (!isPlainObject(entry)) {
          errors.push(`${p}: must be an object`);
          return;
        }
        if (!isNonEmptyString(entry.name)) errors.push(`${p}.name: required non-empty string`);
        if (!isNonEmptyString(entry.mutation)) errors.push(`${p}.mutation: required non-empty string`);
        if (!["failed_as_expected", "unexpected_pass", "syntax_or_harness_error", "not_run"].includes(entry.outcome)) {
          errors.push(`${p}.outcome: must be failed_as_expected, unexpected_pass, syntax_or_harness_error, or not_run`);
        }
        if (entry.outcome === "failed_as_expected") {
          if (!Number.isInteger(entry.exit_code) || entry.exit_code === 0) {
            errors.push(`${p}.exit_code: failed_as_expected break control must record a non-zero integer exit_code`);
          }
          if (entry.restored_rerun !== "passed") {
            errors.push(`${p}.restored_rerun: break control must record restored_rerun === "passed"`);
          }
          if (entry.worktree_clean !== true) {
            errors.push(`${p}.worktree_clean: break control must verify worktree_clean === true after restoration`);
          }
        }
        if (entry.restored_rerun !== undefined && !["passed", "failed", "not_run"].includes(entry.restored_rerun)) {
          errors.push(`${p}.restored_rerun: must be passed, failed, or not_run`);
        }
        if (entry.worktree_clean !== undefined && typeof entry.worktree_clean !== "boolean") {
          errors.push(`${p}.worktree_clean: must be boolean`);
        }
        if (entry.restored_rerun === "passed" && entry.worktree_clean === false) {
          errors.push(`${p}: inconsistent mutation restoration (restored_rerun passed while worktree_clean is false)`);
        }
      });
    }
  }

  if (executable && status === "passed") {
    const hasPositivePass = Array.isArray(pos) && pos.some((entry) => isPlainObject(entry) && entry.outcome === "passed");
    if (!hasPositivePass) {
      errors.push(`${prefix}.positive_controls: status "passed" requires at least one passing positive control`);
    }
    const hasVerifiedBreak = Array.isArray(brk) && brk.some(
      (entry) =>
        isPlainObject(entry) &&
        entry.outcome === "failed_as_expected" &&
        Number.isInteger(entry.exit_code) &&
        entry.exit_code !== 0 &&
        entry.restored_rerun === "passed" &&
        entry.worktree_clean === true
    );
    if (!hasVerifiedBreak) {
      errors.push(`${prefix}.break_controls: status "passed" requires at least one verified break control (failed_as_expected, non-zero exit_code, restored_rerun passed, worktree_clean true)`);
    }
  }
}

function validateTestLocator(locator, prefix, errors) {
  if (isNonEmptyString(locator)) {
    if (locator.startsWith("/") || locator.includes("..")) {
      errors.push(`${prefix}.test_locator: must be a repo-relative path`);
    }
    return;
  }
  if (isPlainObject(locator)) {
    if (locator.scratch_only === true) {
      if (!isNonEmptyString(locator.reason)) {
        errors.push(`${prefix}.test_locator.reason: required non-empty reason when scratch_only is true`);
      }
      return;
    }
    if (!isNonEmptyString(locator.path) || locator.path.startsWith("/") || locator.path.includes("..")) {
      errors.push(`${prefix}.test_locator.path: required repo-relative path`);
    }
    if (locator.assertion !== undefined && !isNonEmptyString(locator.assertion)) {
      errors.push(`${prefix}.test_locator.assertion: must be a non-empty string when present`);
    }
    return;
  }
  errors.push(`${prefix}.test_locator: required repo-relative locator or { scratch_only: true, reason }`);
}

function validateAttribution(rule, prefix, globalFoundFirst, globalAlsoCovers, errors) {
  const localFound = new Set();
  const localKnown = new Set();

  const foundFirst = rule.found_first ?? [];
  const alsoCovers = rule.also_covers ?? [];

  if (!Array.isArray(foundFirst)) {
    errors.push(`${prefix}.found_first: must be an array`);
  } else {
    foundFirst.forEach((entry, idx) => {
      const p = `${prefix}.found_first[${idx}]`;
      if (!isPlainObject(entry)) {
        errors.push(`${p}: must be an object`);
        return;
      }
      if (!isNonEmptyString(entry.defect_id)) {
        errors.push(`${p}.defect_id: required non-empty string`);
        return;
      }
      if (!isNonEmptyString(entry.summary)) {
        errors.push(`${p}.summary: required non-empty string`);
      }
      if (entry.source_kind !== undefined && NON_NEW_DEFECT_SOURCE_KINDS.has(entry.source_kind)) {
        errors.push(`${p}.source_kind: "${entry.source_kind}" cannot be attributed as found_first`);
      }
      if (entry.unmutated_repro !== true) {
        errors.push(`${p}.unmutated_repro: found_first defect must confirm unmutated_repro === true`);
      }
      if (entry.baseline_caught === true) {
        errors.push(`${p}.baseline_caught: defect already caught by baseline suite cannot be classified as marginal found_first`);
      }
      if (localFound.has(entry.defect_id)) {
        errors.push(`${p}.defect_id: duplicate defect_id "${entry.defect_id}" in found_first`);
      }
      localFound.add(entry.defect_id);
      globalFoundFirst.add(entry.defect_id);
    });
  }

  if (!Array.isArray(alsoCovers)) {
    errors.push(`${prefix}.also_covers: must be an array`);
  } else {
    alsoCovers.forEach((entry, idx) => {
      const p = `${prefix}.also_covers[${idx}]`;
      if (!isPlainObject(entry)) {
        errors.push(`${p}: must be an object`);
        return;
      }
      if (!isNonEmptyString(entry.defect_id)) {
        errors.push(`${p}.defect_id: required non-empty string`);
        return;
      }
      if (!isNonEmptyString(entry.summary)) {
        errors.push(`${p}.summary: required non-empty string`);
      }
      if (localKnown.has(entry.defect_id)) {
        errors.push(`${p}.defect_id: duplicate defect_id "${entry.defect_id}" in also_covers`);
      }
      if (localFound.has(entry.defect_id)) {
        errors.push(`${p}.defect_id: "${entry.defect_id}" is double-counted in both found_first and also_covers`);
      }
      localKnown.add(entry.defect_id);
      globalAlsoCovers.add(entry.defect_id);
    });
  }
}

function validateRule(rule, index, seenRuleIds, globalFoundFirst, globalAlsoCovers, errors) {
  const prefix = `rules[${index}]`;
  if (!isPlainObject(rule)) {
    errors.push(`${prefix}: must be an object`);
    return;
  }
  if (!isNonEmptyString(rule.rule_id)) {
    errors.push(`${prefix}.rule_id: required non-empty string`);
  } else if (seenRuleIds.has(rule.rule_id)) {
    errors.push(`${prefix}.rule_id: duplicate rule_id "${rule.rule_id}"`);
  } else {
    seenRuleIds.add(rule.rule_id);
  }

  if (!isNonEmptyString(rule.statement)) {
    errors.push(`${prefix}.statement: required non-empty sentence`);
  }
  if (!isNonEmptyString(rule.source_locator)) {
    errors.push(`${prefix}.source_locator: required non-empty string`);
  }
  if (!Array.isArray(rule.conditions) || !rule.conditions.every(isNonEmptyString)) {
    errors.push(`${prefix}.conditions: required array of non-empty strings`);
  }

  if (!isNonEmptyString(rule.method)) {
    errors.push(`${prefix}.method: required string`);
  } else if (INTEGRATION_EVIDENCE_CLASSES.has(rule.method)) {
    errors.push(`${prefix}.method: "${rule.method}" is an integration-evidence class, not a verification method`);
  } else if (!VERIFICATION_METHODS.includes(rule.method)) {
    errors.push(`${prefix}.method: unsupported method "${rule.method}"`);
  }

  if (!isNonEmptyString(rule.method_reason)) {
    errors.push(`${prefix}.method_reason: required non-empty string`);
  }

  if (!RULE_STATUSES.includes(rule.status)) {
    errors.push(`${prefix}.status: unsupported status "${rule.status}"`);
  }

  if ((rule.method === "blocked" || rule.method === "no_rule") && rule.status === "passed") {
    errors.push(`${prefix}.status: method "${rule.method}" cannot collapse into status "passed"`);
  }
  if (rule.method === "blocked" && rule.status !== "blocked") {
    errors.push(`${prefix}.status: method "blocked" must carry status "blocked"`);
  }
  if (rule.method === "no_rule" && rule.status !== "not_applicable") {
    errors.push(`${prefix}.status: method "no_rule" must carry status "not_applicable"`);
  }

  if (EXECUTABLE_METHODS.has(rule.method)) {
    if (!isPlainObject(rule.tool) || !isNonEmptyString(rule.tool.name) || !isNonEmptyString(rule.tool.version)) {
      errors.push(`${prefix}.tool: executable method requires { name, version }`);
    }
  }

  if (rule.method !== "proof") {
    const claimText = [rule.claim, rule.statement, rule.method_reason].filter(isNonEmptyString).join(" ");
    if (OVERSTATED_PROOF_RE.test(claimText)) {
      errors.push(`${prefix}: non-proof method "${rule.method}" cannot make a formal proof claim`);
    }
  }

  if (!Array.isArray(rule.unknowns) || rule.unknowns.length === 0 || !rule.unknowns.every(isNonEmptyString)) {
    errors.push(`${prefix}.unknowns: required non-empty array of limitation strings`);
  }

  if (rule.method !== "no_rule") {
    validateTestLocator(rule.test_locator, prefix, errors);
  }

  validateCoverage(rule, prefix, errors);
  validateControls(rule, prefix, errors);
  validateAttribution(rule, prefix, globalFoundFirst, globalAlsoCovers, errors);
}

function validateTimings(timings, errors) {
  if (!isPlainObject(timings)) {
    errors.push("timings: required object");
    return;
  }
  if (!isNonNegativeNumber(timings.elapsed_ms)) {
    errors.push("timings.elapsed_ms: required non-negative finite number");
  }
  for (const optionalKey of ["cpu_ms", "ci_incremental_ms", "exploration_ms"]) {
    if (timings[optionalKey] !== undefined && timings[optionalKey] !== null && !isNonNegativeNumber(timings[optionalKey])) {
      errors.push(`timings.${optionalKey}: must be null or a non-negative finite number`);
    }
  }
  if (timings.agent_usage !== undefined && timings.agent_usage !== null) {
    if (!isPlainObject(timings.agent_usage)) {
      errors.push("timings.agent_usage: must be null or an aggregate object");
    } else {
      if (!isNonEmptyString(timings.agent_usage.metric)) {
        errors.push("timings.agent_usage.metric: required non-empty metric name");
      }
      if (!isNonNegativeNumber(timings.agent_usage.value)) {
        errors.push("timings.agent_usage.value: required non-negative finite number");
      }
      if (!isNonEmptyString(timings.agent_usage.source)) {
        errors.push("timings.agent_usage.source: required non-empty source label");
      }
    }
  }
}

function validateReviewer(reviewer, errors) {
  if (!isPlainObject(reviewer)) {
    errors.push("reviewer: required object");
    return;
  }
  if (!REVIEWER_STATUSES.includes(reviewer.status)) {
    errors.push(`reviewer.status: must be one of ${REVIEWER_STATUSES.join(", ")}`);
  }
  if (reviewer.status === "approved" || reviewer.status === "rejected") {
    if (!isPlainObject(reviewer.checks)) {
      errors.push("reviewer.checks: required object when reviewer.status is approved or rejected");
    } else {
      const requiredChecks = [
        "oracle_independent",
        "policy_aligned",
        "claims_bounded",
        "mutation_verified",
        "attribution_honest",
      ];
      for (const key of requiredChecks) {
        if (typeof reviewer.checks[key] !== "boolean") {
          errors.push(`reviewer.checks.${key}: required boolean`);
        } else if (reviewer.status === "approved" && reviewer.checks[key] !== true) {
          errors.push(`reviewer.checks.${key}: approved review cannot have ${key} === false`);
        }
      }
    }
  }
}

export function validateInvariantCheckReceipt(receipt) {
  const errors = [];

  if (!isPlainObject(receipt)) {
    return {
      ok: false,
      schema: null,
      run_id: null,
      errors: ["receipt: must be a JSON object"],
    };
  }

  for (const key of Object.keys(receipt)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key) && !FORBIDDEN_PRIVATE_KEYS.has(key)) {
      errors.push(`${key}: unknown top-level field`);
    }
  }

  scanPrivacyBoundaries(receipt, "", errors);

  if (receipt.schema !== INVARIANT_CHECK_SCHEMA) {
    errors.push(`schema: expected "${INVARIANT_CHECK_SCHEMA}", got ${JSON.stringify(receipt.schema)}`);
  }
  if (!isNonEmptyString(receipt.run_id)) {
    errors.push("run_id: required non-empty string");
  }
  if (!isNonEmptyString(receipt.base_sha) || !SHA40_RE.test(receipt.base_sha)) {
    errors.push("base_sha: required 40-character lowercase hexadecimal revision");
  }
  if (!isNonEmptyString(receipt.tested_sha) || !WORKTREE_DIGEST_RE.test(receipt.tested_sha)) {
    errors.push("tested_sha: required 40-character SHA or worktree:<sha256> / diff:<sha256> digest");
  }
  if (!isNonEmptyString(receipt.change_key)) {
    errors.push("change_key: required non-empty stable change identifier or opaque alias");
  }
  if (typeof receipt.eligible !== "boolean") {
    errors.push("eligible: required boolean");
  } else if (receipt.eligible === false) {
    if (!isNonEmptyString(receipt.no_rule_reason)) {
      errors.push("no_rule_reason: required non-empty string when eligible is false");
    }
  } else if (receipt.no_rule_reason !== undefined && receipt.no_rule_reason !== null) {
    errors.push("no_rule_reason: must be null or omitted when eligible is true");
  }

  if (!Array.isArray(receipt.rules)) {
    errors.push("rules: required array");
  } else {
    if (receipt.eligible === true && receipt.rules.length === 0) {
      errors.push("rules: eligible change must include at least one rule entry");
    }
    const seenRuleIds = new Set();
    const globalFoundFirst = new Set();
    const globalAlsoCovers = new Set();
    receipt.rules.forEach((rule, index) => {
      validateRule(rule, index, seenRuleIds, globalFoundFirst, globalAlsoCovers, errors);
    });
    for (const defectId of globalFoundFirst) {
      if (globalAlsoCovers.has(defectId)) {
        errors.push(`rules: defect_id "${defectId}" cannot appear in both found_first and also_covers across rules`);
      }
    }
  }

  validateTimings(receipt.timings, errors);
  validateReviewer(receipt.reviewer, errors);

  return {
    ok: errors.length === 0,
    schema: receipt.schema ?? null,
    run_id: receipt.run_id ?? null,
    errors,
  };
}

function main(argv) {
  const files = argv.filter((arg) => arg !== "--json");
  const jsonOutput = argv.includes("--json");
  if (files.length === 0) {
    console.error("Usage: node tools/validate_invariant_check.mjs [--json] <receipt.json> [...]");
    process.exit(2);
  }
  let allOk = true;
  const results = [];
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(resolve(file), "utf8"));
    } catch (err) {
      allOk = false;
      results.push({ file, ok: false, errors: [`parse error: ${err.message}`] });
      continue;
    }
    const result = validateInvariantCheckReceipt(parsed);
    if (!result.ok) allOk = false;
    results.push({ file, ...result });
  }
  if (jsonOutput) {
    console.log(JSON.stringify({ ok: allOk, results }, null, 2));
  } else {
    for (const r of results) {
      if (r.ok) {
        console.log(`PASS ${r.file} (${r.run_id})`);
      } else {
        console.error(`FAIL ${r.file}:`);
        for (const err of r.errors) console.error(`  - ${err}`);
      }
    }
  }
  process.exit(allOk ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
