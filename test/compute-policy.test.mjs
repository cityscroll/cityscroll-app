import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EXCEPTIONS_SCHEMA,
  EXCEPTION_SCHEMA,
  EVIDENCE_SCHEMA,
  REGISTRY_RELATIVE,
  auditComputePolicy,
  detectLanguage,
  isComputePath,
  sha256Bytes,
  sha256Text,
  unitCodeDigest,
} from "../tools/compute-policy.mjs";

import { assertHistoryRequirementsForTest } from "../ops/unit_history/requirements.mjs";

assertHistoryRequirementsForTest(import.meta.url);

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOL = join(ROOT, "tools", "compute-policy.mjs");
const NOW = "2026-12-18T00:00:00Z";

const HEAVY_JS = `export function matchVendors(rows, candidates) {
  const matches = [];
  for (const row of rows) {
    for (const candidate of candidates) {
      if (candidate.name.toLowerCase().includes(row.name.toLowerCase())) {
        matches.push(candidate);
      }
    }
  }
  return matches;
}
`;

const HEAVY_PY = `def match_vendors(rows, candidates):
    matches = []
    for row in rows:
        for candidate in candidates:
            if candidate["name"].lower() in row["name"].lower():
                matches.append(candidate)
    return matches
`;

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function put(root, relativePath, contents) {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
  return relativePath;
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "cityscroll-compute-policy-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test User");
  put(root, "README.md", "base\n");
  put(root, REGISTRY_RELATIVE, `${JSON.stringify({ schema: EXCEPTIONS_SCHEMA, exceptions: [] }, null, 2)}\n`);
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

function commitAll(root, message) {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
}

function measurement(overrides = {}) {
  return {
    method: "within_budget",
    unit: "ms",
    input_digest: sha256Text("pinned-representative-input:v1"),
    revisions: { incumbent: "main@base", candidate: "branch@head" },
    engine_counts: { javascript: 1 },
    errors: 0,
    peak_memory: 24,
    samples: [10, 11, 12, 11, 10],
    median: 11,
    ...overrides,
  };
}

function writeEvidence(root, relativePath, payload = measurement()) {
  const body = `${JSON.stringify({ schema: EVIDENCE_SCHEMA, measurement: payload }, null, 2)}\n`;
  put(root, relativePath, body);
  return sha256Bytes(readFileSync(join(root, relativePath)));
}

function writeRegistry(root, exceptions) {
  put(root, REGISTRY_RELATIVE, `${JSON.stringify({ schema: EXCEPTIONS_SCHEMA, exceptions }, null, 2)}\n`);
}

function exceptionFor(root, { path, symbol, evidencePath, evidenceDigest, overrides = {} }) {
  const digest = unitCodeDigest(root, path, symbol).code_digest;
  return {
    schema: EXCEPTION_SCHEMA,
    path,
    symbol,
    owner: "civic-engine",
    input_scale: { max_rows: 1000, unit: "rows" },
    budget: { value: 50, unit: "ms" },
    rationale: "Bounded vendor matching stays in JavaScript until the indexed Rust path covers this caller.",
    evidence_path: evidencePath,
    evidence_digest: evidenceDigest,
    expires_at: "2027-12-31",
    code_digest: digest,
    ...overrides,
  };
}

function writeValidException(root, { path, symbol, evidencePath = "architecture/compute-evidence/slow-matcher.json" }) {
  const digest = writeEvidence(root, evidencePath, measurement());
  writeRegistry(root, [exceptionFor(root, { path, symbol, evidencePath, evidenceDigest: digest })]);
}

function runCli(args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
}

test("diff-aware gate rejects undeclared heavy JavaScript and Python helpers and grandfathers unchanged work", () => {
  const root = makeRepo();
  try {
    put(root, "warehouse/lib/legacy_heavy.mjs", HEAVY_JS);
    commitAll(root, "add legacy heavy helper");

    put(root, "tools/heavy_matcher.mjs", HEAVY_JS);
    put(root, "warehouse/scripts/heavy_matcher.py", HEAVY_PY);
    const report = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.findings.map((finding) => `${finding.path}#${finding.symbol}`).sort(),
      ["tools/heavy_matcher.mjs#matchVendors", "warehouse/scripts/heavy_matcher.py#match_vendors"],
    );
    assert.ok(report.violations.some((violation) => violation.kind === "missing"));
    const cli = runCli(["--root", root, "--base", "HEAD", "--now", NOW, "--check"]);
    assert.equal(cli.status, 1, cli.stdout);
    assert.match(cli.stderr, /COMPUTE POLICY: .*heavy javascript compute requires Rust\/WASM or a measured exception/);

    rmSync(join(root, "tools/heavy_matcher.mjs"));
    rmSync(join(root, "warehouse/scripts/heavy_matcher.py"));
    const grandfather = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(grandfather.ok, true, grandfather.violations.map((violation) => violation.message).join("; "));
    assert.deepEqual(grandfather.findings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("thin SQL wrappers, I/O loops, ordinary CRUD, and Rust adoption pass while extension alone is not proof", () => {
  const root = makeRepo();
  try {
    put(root, "tools/sql_wrapper.mjs", `export async function findNotice(db, id) {
  const result = await db.prepare("SELECT id, title FROM notices WHERE id = ?").bind(id).all();
  return result.results.map((row) => ({ id: row.id, title: row.title }));
}
`);
    put(root, "tools/io_copy.mjs", `import fs from "node:fs";
export function copyFiles(files, destination) {
  const sizes = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(destination, text, { flag: "a" });
    sizes.push(text.length);
  }
  return sizes;
}
`);
    put(root, "warehouse/lib/crud_store.mjs", `export async function upsertNotices(db, rows) {
  for (const row of rows) {
    await db.prepare("INSERT INTO notices (id, title) VALUES (?, ?)").bind(row.id, row.title).run();
  }
}
`);
    put(root, "rust/vendor/src/lib.rs", `pub fn score_vendor(name: &str) -> u32 {
    let mut score = 0u32;
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() {
            score = score.wrapping_add(byte as u32);
        }
    }
    score
}
`);
    put(root, "tools/vendor_binding.mjs", `import { scoreVendorWasm } from "../rust/vendor/pkg/vendor_wasm.js";
export function scoreVendors(rows) {
  const out = [];
  for (const row of rows) {
    out.push(scoreVendorWasm(row.name));
  }
  return out;
}
`);
    const report = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(report.ok, true, report.violations.map((violation) => violation.message).join("; "));
    assert.deepEqual(report.findings, []);

    put(root, "rust/impostor.rs", HEAVY_JS);
    assert.equal(detectLanguage("rust/impostor.rs", HEAVY_JS), "javascript");
    const impostor = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(impostor.ok, false);
    assert.deepEqual(impostor.findings.map((finding) => finding.path), ["rust/impostor.rs"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ordinary lookups, helper calls, type checks, constant regexes, and bounded loops are not heavy", () => {
  const root = makeRepo();
  try {
    put(root, "tools/ordinary_lookup.mjs", `const STATUS_KEYS = ["open", "closed", "pending"];
function cleanText(value) {
  return String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
export function lookupNotice(source, keys) {
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] != null) return source[key];
  }
  return null;
}
export function firstText(candidates) {
  for (const candidate of candidates) {
    const text = cleanText(candidate);
    if (text) return text;
  }
  return null;
}
export function validateFamily(meta) {
  const seen = new Set();
  for (const [familyId, family] of Object.entries(meta.families)) {
    if (Array.isArray(family) || Number.isInteger(family?.family_idx)) return false;
    if (seen.has(familyId)) return false;
  }
  return true;
}
export function hasStatus(value) {
  for (const key of STATUS_KEYS) {
    if (new RegExp("^" + key + "$").test(value)) return true;
  }
  return /^[a-z]+$/i.test(value);
}
`);
    const report = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(report.ok, true, report.violations.map((violation) => violation.message).join("; "));
    assert.deepEqual(report.findings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scaled constructs are rejected with the construct and line in the reason", () => {
  const root = makeRepo();
  try {
    put(root, "tools/nested_scan.mjs", `export function scanAll(rows, candidates) {
  const matches = [];
  for (const row of rows) {
    for (const candidate of candidates) {
      if (candidate.name.includes(row.name)) matches.push(candidate);
    }
  }
  return matches;
}
`);
    put(root, "tools/sort_rows.mjs", `export function sortRows(rows) {
  return rows.slice().sort((left, right) => left.offset - right.offset);
}
`);
    put(root, "tools/index_rows.mjs", `export function indexRows(rows) {
  const byId = new Map();
  for (const row of rows) byId.set(row.id, row);
  return byId;
}
`);
    put(root, "tools/regex_rows.mjs", `export function matchRows(rows, largeText) {
  const hits = [];
  for (const row of rows) {
    if (/needle/.test(largeText)) hits.push(row);
  }
  return hits;
}
`);
    put(root, "tools/scale_python.py", `def sort_rows(rows):
    return sorted(rows, key=lambda row: row["offset"])


def index_rows(rows):
    by_id = {}
    for row in rows:
        by_id[row["id"]] = row
    return by_id


def match_rows(rows, large_text):
    hits = []
    for row in rows:
        if re.search("needle", large_text):
            hits.append(row)
    return hits
`);
    const report = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(report.ok, false);
    const reasonsFor = (path, symbol) => {
      const finding = report.findings.find((item) => item.path === path && item.symbol === symbol);
      assert.ok(finding, `${path}#${symbol} was not flagged: ${report.violations.map((violation) => violation.message).join("; ")}`);
      return finding.reasons;
    };
    assert.ok(reasonsFor("tools/nested_scan.mjs", "scanAll").some((reason) => /^nested_iteration at line 4$/.test(reason)));
    assert.ok(reasonsFor("tools/sort_rows.mjs", "sortRows").some((reason) => /^sort_over_input at line 2$/.test(reason)));
    assert.ok(reasonsFor("tools/index_rows.mjs", "indexRows").some((reason) => /^index_build at line 3$/.test(reason)));
    assert.ok(reasonsFor("tools/regex_rows.mjs", "matchRows").some((reason) => /^repeated_regex at line 4$/.test(reason)));
    assert.ok(reasonsFor("tools/scale_python.py", "sort_rows").some((reason) => /^sort_over_input at line 2$/.test(reason)));
    assert.ok(reasonsFor("tools/scale_python.py", "index_rows").some((reason) => /^index_build at line 8$/.test(reason)));
    assert.ok(reasonsFor("tools/scale_python.py", "match_rows").some((reason) => /^repeated_regex at line 15$/.test(reason)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a measured exception passes and mutation, expiry, owner, evidence, and budget failures are rejected", () => {
  const root = makeRepo();
  try {
    const heavyPath = "warehouse/lib/slow_matcher.mjs";
    put(root, heavyPath, HEAVY_JS);
    writeValidException(root, { path: heavyPath, symbol: "matchVendors" });
    const healthy = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(healthy.ok, true, healthy.violations.map((violation) => violation.message).join("; "));
    assert.equal(healthy.findings.length, 1);
    assert.equal(healthy.exceptions_checked, 1);
    assert.equal(isComputePath(heavyPath), true);

    const evidencePath = "architecture/compute-evidence/slow-matcher.json";
    const evidenceDigest = sha256Bytes(readFileSync(join(root, evidencePath)));
    const baseException = exceptionFor(root, {
      path: heavyPath,
      symbol: "matchVendors",
      evidencePath,
      evidenceDigest,
    });

    for (const [label, overrides, expected] of [
      ["expired", { expires_at: "2020-01-01" }, /expired/],
      ["missing owner", { owner: undefined }, /owner is required/],
      ["broad owner", { owner: "*" }, /narrow accountable owner/],
      ["broad path glob", { path: "warehouse/lib/*.mjs" }, /exact source file/],
      ["missing evidence digest", { evidence_digest: undefined }, /evidence_digest/],
      ["wrong evidence digest", { evidence_digest: sha256Text("wrong") }, /does not match the evidence payload/],
      ["missing budget unit", { budget: { value: 50 } }, /budget\.unit is required/],
      ["unbounded input scale", { input_scale: { unit: "rows" } }, /positive numeric bound/],
      ["vague recheck trigger", { expires_at: undefined, recheck_trigger: "later" }, /objective numeric threshold/],
    ]) {
      writeRegistry(root, [{ ...baseException, ...overrides }]);
      const report = auditComputePolicy({ root, base: "HEAD", now: NOW });
      assert.equal(report.ok, false, label);
      assert.ok(
        report.violations.some((violation) => expected.test(violation.message)),
        `${label}: ${report.violations.map((violation) => violation.message).join("; ")}`,
      );
    }

    writeRegistry(root, [{
      ...baseException,
      expires_at: undefined,
      recheck_trigger: { metric: "rows_per_run", threshold: 1000, action: "rerun the pinned comparison" },
    }]);
    const trigger = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(trigger.ok, true, trigger.violations.map((violation) => violation.message).join("; "));

    writeRegistry(root, [baseException]);
    rmSync(join(root, evidencePath));
    const missingEvidence = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(missingEvidence.ok, false);
    assert.ok(missingEvidence.violations.some((violation) => /evidence_path does not exist/.test(violation.message)));

    const overBudgetDigest = writeEvidence(root, evidencePath, measurement({
      samples: [60, 61, 62, 61, 60],
      median: 61,
    }));
    writeRegistry(root, [{ ...baseException, evidence_digest: overBudgetDigest }]);
    const overBudget = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(overBudget.ok, false);
    assert.ok(overBudget.violations.some((violation) => /exceeds budget/.test(violation.message)));

    const badMedianDigest = writeEvidence(root, evidencePath, measurement({ median: 99 }));
    writeRegistry(root, [{ ...baseException, evidence_digest: badMedianDigest }]);
    const badMedian = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(badMedian.ok, false);
    assert.ok(badMedian.violations.some((violation) => /median does not match/.test(violation.message)));

    const restoredDigest = writeEvidence(root, evidencePath, measurement());
    writeRegistry(root, [exceptionFor(root, { path: heavyPath, symbol: "matchVendors", evidencePath, evidenceDigest: restoredDigest })]);
    assert.equal(auditComputePolicy({ root, base: "HEAD", now: NOW }).ok, true);

    put(root, heavyPath, `${HEAVY_JS}// caller changed after measurement\n`);
    const mutated = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(mutated.ok, false);
    assert.ok(mutated.violations.some((violation) => /code_digest does not match/.test(violation.message)));

    writeRegistry(root, []);
    const removed = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(removed.ok, false);
    assert.ok(removed.violations.some((violation) => violation.kind === "missing"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pinned representative comparison passes and rejects non-alternating runs or recorded errors", () => {
  const root = makeRepo();
  try {
    const heavyPath = "entity_resolution/matchers/slow_pair.mjs";
    put(root, heavyPath, HEAVY_JS);
    const evidencePath = "architecture/compute-evidence/slow-pair.json";
    const runs = [
      { path: "incumbent", value: 9 }, { path: "candidate", value: 12 },
      { path: "incumbent", value: 10 }, { path: "candidate", value: 13 },
      { path: "incumbent", value: 9 }, { path: "candidate", value: 12 },
      { path: "incumbent", value: 10 }, { path: "candidate", value: 13 },
      { path: "incumbent", value: 9 }, { path: "candidate", value: 12 },
    ];
    const pinned = {
      method: "pinned_comparison",
      unit: "ms",
      input_digest: sha256Text("pinned-pairs:v1"),
      pinned_inputs: { description: "200 pinned vendor pairs", digest: sha256Text("pinned-pairs-200") },
      runs,
      incumbent: {
        median: 9,
        peak_memory: 18,
        input_digest: sha256Text("pinned-pairs:v1"),
        revisions: { incumbent: "main@base" },
        engine_counts: { wasm: 1 },
        errors: 0,
      },
      candidate: {
        median: 12,
        peak_memory: 24,
        input_digest: sha256Text("pinned-pairs:v1"),
        revisions: { candidate: "branch@head" },
        engine_counts: { javascript: 1 },
        errors: 0,
      },
    };
    const digest = writeEvidence(root, evidencePath, pinned);
    writeRegistry(root, [exceptionFor(root, {
      path: heavyPath,
      symbol: "matchVendors",
      evidencePath,
      evidenceDigest: digest,
    })]);
    const valid = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(valid.ok, true, valid.violations.map((violation) => violation.message).join("; "));

    const reordered = { ...pinned, runs: [runs[0], runs[0], ...runs.slice(1)] };
    const reorderedDigest = writeEvidence(root, evidencePath, reordered);
    writeRegistry(root, [exceptionFor(root, {
      path: heavyPath,
      symbol: "matchVendors",
      evidencePath,
      evidenceDigest: reorderedDigest,
    })]);
    const alternation = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(alternation.ok, false);
    assert.ok(alternation.violations.some((violation) => /alternat/.test(violation.message)));

    const errorDigest = writeEvidence(root, evidencePath, {
      ...pinned,
      candidate: { ...pinned.candidate, errors: 1 },
    });
    writeRegistry(root, [exceptionFor(root, {
      path: heavyPath,
      symbol: "matchVendors",
      evidencePath,
      evidenceDigest: errorDigest,
    })]);
    const errored = auditComputePolicy({ root, base: "HEAD", now: NOW });
    assert.equal(errored.ok, false);
    assert.ok(errored.violations.some((violation) => /errors/.test(violation.message)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renaming an approved helper invalidates its exception and a new caller of an unchanged heavy helper fails", () => {
  const root = makeRepo();
  try {
    const helperPath = "warehouse/lib/helper.mjs";
    put(root, helperPath, HEAVY_JS);
    const evidencePath = "architecture/compute-evidence/helper.json";
    const evidenceDigest = writeEvidence(root, evidencePath, measurement());
    commitAll(root, "add heavy helper");
    const baseCommit = git(root, "rev-parse", "HEAD");
    const exception = exceptionFor(root, {
      path: helperPath,
      symbol: "matchVendors",
      evidencePath,
      evidenceDigest,
    });
    writeRegistry(root, [exception]);
    commitAll(root, "record measured exception");
    const approvedCommit = git(root, "rev-parse", "HEAD");
    assert.equal(auditComputePolicy({ root, base: baseCommit, now: NOW }).ok, true);

    put(root, "tools/new_caller.mjs", `import { matchVendors } from "../warehouse/lib/helper.mjs";
export function buildMatches(rows, candidates) {
  return matchVendors(rows, candidates);
}
`);
    const caller = auditComputePolicy({ root, base: approvedCommit, now: NOW });
    assert.equal(caller.ok, false);
    const callerFinding = caller.findings.find((finding) => finding.path === "tools/new_caller.mjs");
    assert.ok(callerFinding, caller.violations.map((violation) => violation.message).join("; "));
    assert.ok(callerFinding.reasons.some((reason) => reason.startsWith("imported_heavy_helper:warehouse/lib/helper.mjs#")));
    rmSync(join(root, "tools/new_caller.mjs"));

    git(root, "mv", helperPath, "warehouse/lib/renamed_helper.mjs");
    commitAll(root, "rename approved helper");
    const renamed = auditComputePolicy({ root, base: approvedCommit, now: NOW });
    assert.equal(renamed.ok, false);
    assert.ok(renamed.violations.some((violation) => /caller symbol no longer exists|caller file no longer exists/.test(violation.message)));
    assert.ok(renamed.findings.some((finding) => finding.path === "warehouse/lib/renamed_helper.mjs"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale base revision does not widen the diff past the current base branch", () => {
  const root = makeRepo();
  const previous = process.env.COMPUTE_POLICY_BASE;
  try {
    const staleBase = git(root, "rev-parse", "HEAD");
    put(root, "worker/src/lib/upstream_heavy.mjs", HEAVY_JS);
    commitAll(root, "upstream main advances");
    const currentBase = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", currentBase);
    process.env.COMPUTE_POLICY_BASE = staleBase;
    const report = auditComputePolicy({ root, now: NOW });
    assert.equal(report.ok, true, report.violations.map((violation) => violation.message).join("; "));
    assert.deepEqual(report.findings, []);
  } finally {
    if (previous === undefined) delete process.env.COMPUTE_POLICY_BASE;
    else process.env.COMPUTE_POLICY_BASE = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exception for a thin caller of a heavy helper stays valid when that caller is unchanged", () => {
  const root = makeRepo();
  try {
    put(root, "warehouse/lib/helper.mjs", HEAVY_JS);
    const evidencePath = "architecture/compute-evidence/helper.json";
    const evidenceDigest = writeEvidence(root, evidencePath, measurement());
    put(root, "tools/thin_caller.mjs", `import { matchVendors } from "../warehouse/lib/helper.mjs";
export function buildMatches(rows, candidates) {
  return matchVendors(rows, candidates);
}
`);
    commitAll(root, "add thin caller");
    writeRegistry(root, [exceptionFor(root, {
      path: "tools/thin_caller.mjs",
      symbol: "buildMatches",
      evidencePath,
      evidenceDigest,
    })]);
    commitAll(root, "record caller exception");
    const approved = git(root, "rev-parse", "HEAD");
    put(root, "tools/unrelated.mjs", "export const ready = true;\n");
    commitAll(root, "unrelated addition");
    const report = auditComputePolicy({ root, base: approved, now: NOW });
    assert.equal(report.ok, true, report.violations.map((violation) => violation.message).join("; "));

    put(root, "tools/thin_caller.mjs", `export function buildMatches(rows, candidates) {
  return candidates;
}
`);
    commitAll(root, "drop helper call");
    const stale = auditComputePolicy({ root, base: approved, now: NOW });
    assert.equal(stale.ok, false);
    assert.ok(stale.violations.some((violation) => /no longer contains a heavy slow-language construct/.test(violation.message)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the repository gate is green on this change and the mandatory CI path wires the policy check", () => {
  const report = auditComputePolicy({ root: ROOT, now: NOW });
  assert.equal(report.ok, true, report.violations.map((violation) => violation.message).join("; "));
  const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.ok(ci.includes("Compute language policy gate"));
  assert.ok(ci.includes("run: node tools/compute-policy.mjs --check"));
  const reconciliation = readFileSync(join(ROOT, ".github", "workflows", "architecture-reconciliation.yml"), "utf8");
  assert.ok(reconciliation.includes('"tools/compute-policy.mjs"'));
  assert.ok(reconciliation.includes('"test/compute-policy.test.mjs"'));
  assert.ok(reconciliation.includes("node tools/compute-policy.mjs --check"));
  const preflight = readFileSync(join(ROOT, "tools", "preflight-required-checks.sh"), "utf8");
  assert.ok(preflight.includes("run_and_fail node tools/compute-policy.mjs --check"));
  assert.ok(readFileSync(join(ROOT, "ARCHITECTURE.md"), "utf8").includes("Slower-language compute needs a measured exception."));
});
