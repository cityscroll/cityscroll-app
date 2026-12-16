/**
 * Exhaustive bound on capabilities/evidence_classification.mjs.
 *
 * The policy rank table below is the oracle. It never calls
 * deriveMaximumProvableClass, assertReceiptEvidenceClass, or evidenceClassRank.
 * Each row lists the facts that authorize that class. A receipt's expected
 * class is the strongest row whose facts all hold, or "unknown" when none do.
 * The classifier is only the system under test.
 *
 * The product is the declared finite fact space: contract identity, protocol
 * exchange, network observation, provider-issued versus shaped identifiers,
 * rehearsal vetoes, handler import, deployment attestation, and a distinct
 * agent session. Invalid shapes stay inside the product so a malformed fact
 * cannot combine with a stronger fact and slip upward.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
  EVIDENCE_CLASSES,
  assertReceiptEvidenceClass,
  deriveMaximumProvableClass,
} from "../capabilities/evidence_classification.mjs";
import {
  VERIFICATION_METHODS,
  validateInvariantCheckReceipt,
} from "../tools/validate_invariant_check.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLASSIFIER = path.join(REPO, "capabilities/evidence_classification.mjs");

const AUTHORIZED = Object.freeze([
  "local_contract",
  "local_protocol_interop",
  "external_live_endpoint",
  "cloudflare_os_deployed",
  "cloudflare_os_agent_exercised",
]);

// Independent of evidenceClassRank. Unknown sits strictly below every class.
const POLICY_RANK = Object.freeze({
  unknown: -1,
  local_contract: 0,
  local_protocol_interop: 1,
  external_live_endpoint: 2,
  cloudflare_os_deployed: 3,
  cloudflare_os_agent_exercised: 4,
});

const POLICY_RANK_TABLE = Object.freeze([
  { className: "local_contract", requires: ["contract"] },
  { className: "local_protocol_interop", requires: ["contract", "protocol"] },
  {
    className: "external_live_endpoint",
    requires: ["contract", "protocol", "network", "provider_id", "no_rehearsal", "no_handler_import"],
  },
  {
    className: "cloudflare_os_deployed",
    requires: ["contract", "protocol", "network", "provider_id", "no_rehearsal", "no_handler_import", "attestation"],
  },
  {
    className: "cloudflare_os_agent_exercised",
    requires: [
      "contract", "protocol", "network", "provider_id", "no_rehearsal", "no_handler_import",
      "attestation", "distinct_session",
    ],
  },
]);

const AXES = Object.freeze({
  contract: ["none", "schema_only", "card_only", "both"],
  protocol: ["none", "transport", "version", "both"],
  network: ["absent", "valid", "intercepted", "wrong_transport", "dns_false", "missing_status"],
  identifier: ["absent", "provider_worker", "provider_deployment", "shaped_url", "shaped_id", "unverified", "bad_shape"],
  rehearsal: ["none", "mode", "live_false", "loader_false", "executor", "transport_flag", "handle_flag"],
  handler: ["absent", "imports", "other", "non_string"],
  attestation: ["absent", "valid", "control_false", "bad_sha"],
  session: ["absent", "valid", "not_issued", "empty"],
});

const PROVIDER_VERSION = "3fa1c2b0-9e4d-4a2f-8b1a-6c0d5e7f9a11";
const RECEIPT_SHA256 = "ab".repeat(32);
const HANDLER_IMPORT = 'import { handleMcp } from "../src/mcp.mjs";';
const OTHER_IMPORT = 'import { listTools } from "../src/mcp.mjs";';

const ATTESTATION_NEEDLE = `if (!hasDeploymentAttestation) {
    deployedErrors.push("missing cloudflare_os_deployment.control_plane_response / provider_receipt_sha256 attestation");
    return { maxClass: "external_live_endpoint", errors: deployedErrors, disqualifying };
  }`;

const REHEARSAL_NEEDLE = `const canBeLive = hasNetworkObservation
    && hasProviderIdentifier
    && disqualifying.length === 0
    && !importsHandleMcp;`;

function policyFlags(facts) {
  return {
    contract: facts.contract === "both",
    protocol: facts.protocol !== "none",
    network: facts.network === "valid",
    provider_id: facts.identifier === "provider_worker" || facts.identifier === "provider_deployment",
    no_rehearsal: facts.rehearsal === "none",
    no_handler_import: facts.handler !== "imports",
    attestation: facts.attestation === "valid",
    distinct_session: facts.session === "valid",
  };
}

function expectedClass(facts) {
  const flags = policyFlags(facts);
  let best = "unknown";
  let bestRank = POLICY_RANK.unknown;
  for (const row of POLICY_RANK_TABLE) {
    if (!row.requires.every((key) => flags[key])) continue;
    const rank = POLICY_RANK[row.className];
    if (rank > bestRank) {
      best = row.className;
      bestRank = rank;
    }
  }
  return best;
}

function providerIdentifier(kind, value, verifiedBy) {
  return {
    kind,
    value,
    verified_by: verifiedBy,
    verification_method: "GET /client/v4/accounts/{id}/workers/deployments",
  };
}

function materialize(facts) {
  const receipt = {};
  if (facts.contract === "both" || facts.contract === "schema_only") receipt.schema = "cityscroll.example_receipt.v1";
  if (facts.contract === "both" || facts.contract === "card_only") receipt.card = "example";
  if (facts.protocol !== "none") {
    receipt.protocol = {};
    if (facts.protocol === "transport" || facts.protocol === "both") receipt.protocol.transport = "Streamable HTTP";
    if (facts.protocol === "version" || facts.protocol === "both") receipt.protocol.negotiated_version = "2025-06-18";
  }
  if (facts.network === "valid") {
    receipt.network_observation = { transport: "public-internet", dns_resolved: true, response_status: 200 };
  } else if (facts.network === "intercepted") {
    receipt.network_observation = {
      transport: "public-internet", dns_resolved: true, response_status: 200, transport_intercepted: true,
    };
  } else if (facts.network === "wrong_transport") {
    receipt.network_observation = { transport: "loopback", dns_resolved: true, response_status: 200 };
  } else if (facts.network === "dns_false") {
    receipt.network_observation = { transport: "public-internet", dns_resolved: false, response_status: 200 };
  } else if (facts.network === "missing_status") {
    receipt.network_observation = { transport: "public-internet", dns_resolved: true };
  }
  if (facts.identifier === "provider_worker") {
    receipt.provider_issued_identifier = providerIdentifier("worker_version", PROVIDER_VERSION, "cloudflare_api");
  } else if (facts.identifier === "provider_deployment") {
    receipt.provider_issued_identifier = providerIdentifier("deployment_id", "deploy-9f3a", "cloudflare_deploy_output");
  } else if (facts.identifier === "shaped_url") {
    receipt.url = "https://cs10-canary.workers.dev";
  } else if (facts.identifier === "shaped_id") {
    receipt.deployment_id = "cs12-cloudflare-os-router-v1";
  } else if (facts.identifier === "unverified") {
    receipt.provider_issued_identifier = providerIdentifier("worker_version", PROVIDER_VERSION, "local_fixture");
  } else if (facts.identifier === "bad_shape") {
    receipt.provider_issued_identifier = providerIdentifier("worker_version", "not-a-version", "cloudflare_api");
  }
  if (facts.rehearsal === "mode") receipt.nested = { mode: "isolated-rehearsal" };
  else if (facts.rehearsal === "live_false") receipt.nested = { live: false };
  else if (facts.rehearsal === "loader_false") receipt.nested = { dynamic_worker_loader: false };
  else if (facts.rehearsal === "executor") receipt.nested = { executor: "local-rehearsal-harness" };
  else if (facts.rehearsal === "transport_flag") receipt.nested = { transport_intercepted: true };
  else if (facts.rehearsal === "handle_flag") receipt.nested = { handle_mcp_imported: true };
  if (facts.attestation === "valid") {
    receipt.cloudflare_os_deployment = { control_plane_response: true, provider_receipt_sha256: RECEIPT_SHA256 };
  } else if (facts.attestation === "control_false") {
    receipt.cloudflare_os_deployment = { control_plane_response: false, provider_receipt_sha256: RECEIPT_SHA256 };
  } else if (facts.attestation === "bad_sha") {
    receipt.cloudflare_os_deployment = { control_plane_response: true, provider_receipt_sha256: "not-a-digest" };
  }
  if (facts.session === "valid") {
    receipt.cloudflare_os_agent_session = { provider_issued: true, session_id: "cf-os-session-abc123" };
  } else if (facts.session === "not_issued") {
    receipt.cloudflare_os_agent_session = { provider_issued: false, session_id: "cf-os-session-abc123" };
  } else if (facts.session === "empty") {
    receipt.cloudflare_os_agent_session = { provider_issued: true, session_id: "" };
  }
  let sourceText;
  if (facts.handler === "imports") sourceText = HANDLER_IMPORT;
  else if (facts.handler === "other") sourceText = OTHER_IMPORT;
  else if (facts.handler === "non_string") sourceText = 12;
  return { receipt, sourceText };
}

function classify(receipt, sourceText) {
  return sourceText === undefined
    ? deriveMaximumProvableClass(receipt)
    : deriveMaximumProvableClass(receipt, { sourceText });
}

function declare(receipt, sourceText, evidenceClass) {
  receipt.evidence_class = evidenceClass;
  receipt.execution_environment = "node-in-process-fixture";
  if (sourceText === undefined) assertReceiptEvidenceClass(receipt);
  else assertReceiptEvidenceClass(receipt, { sourceText });
}

function productSize() {
  return Object.values(AXES).reduce((total, values) => total * values.length, 1);
}

function evaluateFactTable() {
  const seen = new Set();
  let evaluated = 0;
  // Most rows reject several declared classes. Skipping stack traces keeps
  // those expected failures cheap. The limit is restored for a real mismatch.
  const previousStackLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  const started = performance.now();
  try {
    for (const contract of AXES.contract) {
      for (const protocol of AXES.protocol) {
        for (const network of AXES.network) {
          for (const identifier of AXES.identifier) {
            for (const rehearsal of AXES.rehearsal) {
              for (const handler of AXES.handler) {
                for (const attestation of AXES.attestation) {
                  for (const session of AXES.session) {
                    const facts = { contract, protocol, network, identifier, rehearsal, handler, attestation, session };
                    const expected = expectedClass(facts);
                    const { receipt, sourceText } = materialize(facts);
                    const { maxClass } = classify(receipt, sourceText);
                    if (maxClass !== expected) {
                      Error.stackTraceLimit = previousStackLimit;
                      assert.fail(`facts ${JSON.stringify(facts)} derived ${maxClass}, policy table authorizes ${expected}`);
                    }
                    for (const name of AUTHORIZED) {
                      const shouldThrow = POLICY_RANK[name] > POLICY_RANK[expected];
                      let threw = false;
                      try {
                        declare(receipt, sourceText, name);
                      } catch {
                        threw = true;
                      }
                      if (threw !== shouldThrow) {
                        Error.stackTraceLimit = previousStackLimit;
                        assert.fail(
                          `facts ${JSON.stringify(facts)} declaring ${name} threw=${threw}, expected throw=${shouldThrow}, derived ${maxClass}`,
                        );
                      }
                    }
                    seen.add(expected);
                    evaluated += 1;
                  }
                }
              }
            }
          }
        }
      }
    }
    return { evaluated, elapsedMs: performance.now() - started, seen };
  } finally {
    Error.stackTraceLimit = previousStackLimit;
  }
}

const CANONICAL = Object.freeze([
  {
    name: "local_contract",
    facts: {
      contract: "both", protocol: "none", network: "absent", identifier: "absent",
      rehearsal: "none", handler: "absent", attestation: "absent", session: "absent",
    },
  },
  {
    name: "local_protocol_interop",
    facts: {
      contract: "both", protocol: "both", network: "absent", identifier: "absent",
      rehearsal: "none", handler: "absent", attestation: "absent", session: "absent",
    },
  },
  {
    name: "external_live_endpoint",
    facts: {
      contract: "both", protocol: "both", network: "valid", identifier: "provider_worker",
      rehearsal: "none", handler: "absent", attestation: "absent", session: "absent",
    },
  },
  {
    name: "cloudflare_os_deployed",
    facts: {
      contract: "both", protocol: "both", network: "valid", identifier: "provider_worker",
      rehearsal: "none", handler: "absent", attestation: "valid", session: "absent",
    },
  },
  {
    name: "cloudflare_os_agent_exercised",
    facts: {
      contract: "both", protocol: "both", network: "valid", identifier: "provider_deployment",
      rehearsal: "none", handler: "other", attestation: "valid", session: "valid",
    },
  },
]);

function git(args) {
  const result = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

function probeSource(moduleHref) {
  return `
import { deriveMaximumProvableClass } from ${JSON.stringify(moduleHref)};
const provider = {
  kind: "worker_version",
  value: ${JSON.stringify(PROVIDER_VERSION)},
  verified_by: "cloudflare_api",
  verification_method: "GET /client/v4/accounts/{id}/workers/deployments",
};
const sha = ${JSON.stringify(RECEIPT_SHA256)};
const live = {
  schema: "cityscroll.example_receipt.v1",
  card: "example",
  protocol: { transport: "Streamable HTTP", negotiated_version: "2025-06-18" },
  network_observation: { transport: "public-internet", dns_resolved: true, response_status: 200 },
  provider_issued_identifier: provider,
};
const mode = process.argv[2];
let receipt;
let expected;
if (mode === "attestation") {
  receipt = live;
  expected = "external_live_endpoint";
} else if (mode === "rehearsal") {
  receipt = {
    ...live,
    nested: { mode: "isolated-rehearsal" },
    cloudflare_os_deployment: { control_plane_response: true, provider_receipt_sha256: sha },
    cloudflare_os_agent_session: { provider_issued: true, session_id: "cf-os-session-abc123" },
  };
  expected = "local_protocol_interop";
} else {
  console.error("unknown probe");
  process.exit(3);
}
const { maxClass } = deriveMaximumProvableClass(receipt);
if (maxClass !== expected) {
  console.error(mode + " classified " + maxClass + " ; policy expects " + expected);
  process.exit(2);
}
`;
}

function runProbe(moduleHref, mode) {
  const dir = mkdtempSync(path.join(tmpdir(), "cityscroll-evidence-probe-"));
  try {
    const script = path.join(dir, "probe.mjs");
    writeFileSync(script, probeSource(moduleHref));
    return spawnSync(process.execPath, ["--require", path.join(REPO, "tools/test_network.cjs"), script, mode], {
      cwd: REPO,
      encoding: "utf8",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeMutant(dir, source, needle, replacement) {
  if (!source.includes(needle)) throw new Error("mutation needle was not found");
  const changed = source.replace(needle, replacement);
  if (changed === source) throw new Error("mutation did not change the classifier");
  const file = path.join(dir, "evidence_classification.mjs");
  writeFileSync(file, changed);
  return pathToFileURL(file).href;
}

test("every fact combination stays inside the independent policy rank", () => {
  assert.deepEqual([...EVIDENCE_CLASSES], [...AUTHORIZED]);
  for (const witness of CANONICAL) {
    const { receipt, sourceText } = materialize(witness.facts);
    assert.equal(expectedClass(witness.facts), witness.name);
    assert.equal(classify(receipt, sourceText).maxClass, witness.name, witness.name);
    declare(receipt, sourceText, witness.name);
    for (const weaker of AUTHORIZED) {
      if (POLICY_RANK[weaker] > POLICY_RANK[witness.name]) continue;
      declare(receipt, sourceText, weaker);
    }
    const stronger = AUTHORIZED.find((name) => POLICY_RANK[name] === POLICY_RANK[witness.name] + 1);
    if (stronger) {
      assert.throws(() => declare(receipt, sourceText, stronger), new RegExp(witness.name));
    }
  }

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("classification bound must not call fetch");
  };
  let report;
  try {
    report = evaluateFactTable();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
  assert.equal(report.evaluated, productSize());
  for (const name of ["unknown", ...AUTHORIZED]) {
    assert.equal(report.seen.has(name), true, `missing positive witness for ${name}`);
  }
  // 10s failed on a loaded site-node runner (10366ms) while a quiet run was under 7s.
  // 20s still rejects a runaway table and leaves headroom for that shared runner.
  assert.ok(report.elapsedMs < 20_000, `fact table took ${report.elapsedMs}ms`);

  const source = readFileSync(CLASSIFIER, "utf8");
  const before = createHash("sha256").update(source).digest("hex");
  const stock = pathToFileURL(CLASSIFIER).href;
  assert.equal(runProbe(stock, "attestation").status, 0);
  assert.equal(runProbe(stock, "rehearsal").status, 0);
  const dir = mkdtempSync(path.join(tmpdir(), "cityscroll-evidence-mutant-"));
  let attestationStatus = 0;
  let rehearsalStatus = 0;
  try {
    const dropAttestation = writeMutant(
      dir,
      source,
      ATTESTATION_NEEDLE,
      `if (!hasDeploymentAttestation) {
    deployedErrors.push("missing cloudflare_os_deployment.control_plane_response / provider_receipt_sha256 attestation");
  }`,
    );
    attestationStatus = runProbe(dropAttestation, "attestation").status;
    const dropRehearsal = writeMutant(
      dir,
      source,
      REHEARSAL_NEEDLE,
      `const canBeLive = hasNetworkObservation
    && hasProviderIdentifier
    && !importsHandleMcp;`,
    );
    rehearsalStatus = runProbe(dropRehearsal, "rehearsal").status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(attestationStatus, 2);
  assert.equal(rehearsalStatus, 2);
  assert.equal(runProbe(stock, "attestation").status, 0);
  assert.equal(runProbe(stock, "rehearsal").status, 0);
  assert.equal(createHash("sha256").update(readFileSync(CLASSIFIER)).digest("hex"), before);
  const diff = spawnSync("git", ["diff", "--", "capabilities/evidence_classification.mjs"], { cwd: REPO, encoding: "utf8" });
  assert.equal(diff.status, 0);
  assert.equal(diff.stdout, "");

  const domain = Object.entries(AXES).map(([name, values]) => `${name}(${values.length})`).join(" x ");
  const receipt = {
    schema: "cityscroll.invariant_check.v1",
    run_id: "integration-evidence-claim-strength",
    base_sha: git(["merge-base", "HEAD", "origin/main"]),
    tested_sha: git(["rev-parse", "HEAD"]),
    change_key: "cffe12d67e328",
    eligible: true,
    no_rule_reason: null,
    rules: [{
      rule_id: "evidence.classification.claim_strength",
      statement: "No combination of contract, protocol, network, identifier, rehearsal, handler-import, attestation, or session facts proves a stronger integration-evidence class than those facts authorize.",
      source_locator: "capabilities/evidence_classification.mjs",
      conditions: [
        "Five integration-evidence classes, weakest to strongest: local_contract, local_protocol_interop, external_live_endpoint, cloudflare_os_deployed, cloudflare_os_agent_exercised.",
        "A class is authorized only when every fact that row requires is present. Shaped identifiers, rehearsal flags, and a handleMcp import do not satisfy a stronger row.",
        "Verification methods are a separate vocabulary from the five integration-evidence classes.",
      ],
      method: "bounded_check",
      method_reason: "The receipt facts are a finite product of categorical choices, so every combination can be checked against the real classifier.",
      tool: { name: "node:test", version: process.versions.node },
      coverage: {
        domain,
        enumerated_cases: report.evaluated,
      },
      status: "passed",
      positive_controls: CANONICAL.map((witness) => ({
        name: witness.name,
        outcome: "passed",
        trace: `Canonical ${witness.name} facts derive ${witness.name} and accept that class.`,
      })),
      break_controls: [
        {
          name: "drop-attestation-return",
          mutation: "Removed the early return that keeps a receipt without deployment attestation at external_live_endpoint, in a disposable copy of capabilities/evidence_classification.mjs.",
          outcome: "failed_as_expected",
          exit_code: attestationStatus,
          restored_rerun: "passed",
          worktree_clean: true,
        },
        {
          name: "drop-rehearsal-veto",
          mutation: "Removed the disqualifying-flag conjunct from the live-evidence guard, in a disposable copy of capabilities/evidence_classification.mjs.",
          outcome: "failed_as_expected",
          exit_code: rehearsalStatus,
          restored_rerun: "passed",
          worktree_clean: true,
        },
      ],
      unknowns: [
        "The table partitions each fact into the shapes the contract distinguishes. It does not enumerate every possible string.",
        "execution_environment is checked for membership in the four published names. The class ladder does not pair an environment with a class.",
        "This check uses fixture receipts only. It does not prove that a live deployment or an agent session exists.",
        "No production endpoint is called.",
      ],
      test_locator: {
        path: "test/os_evidence_classification_invariants.test.mjs",
        assertion: "every fact combination stays inside the independent policy rank",
      },
      found_first: [],
      also_covers: [],
    }],
    timings: {
      elapsed_ms: Math.round(report.elapsedMs),
      cpu_ms: null,
      ci_incremental_ms: null,
      exploration_ms: Math.round(report.elapsedMs),
      agent_usage: null,
    },
    reviewer: { status: "pending" },
  };
  const validated = validateInvariantCheckReceipt(receipt);
  assert.equal(validated.ok, true, validated.errors.join("\n"));
});

test("malformed, unknown, and contradictory receipts cannot claim a stronger class", () => {
  assert.equal(classify(null).maxClass, "unknown");
  assert.equal(classify([]).maxClass, "unknown");
  assert.equal(classify("receipt").maxClass, "unknown");
  assert.throws(
    () => assertReceiptEvidenceClass({ evidence_class: "local_contract", execution_environment: "node-in-process-fixture" }),
    /does not carry enough fact/,
  );

  for (const method of VERIFICATION_METHODS) {
    assert.throws(
      () => assertReceiptEvidenceClass({
        schema: "cityscroll.example_receipt.v1",
        card: "example",
        evidence_class: method,
        execution_environment: "node-in-process-fixture",
      }),
      /evidence_class is missing or invalid/,
    );
  }
  assert.throws(
    () => assertReceiptEvidenceClass({
      schema: "cityscroll.example_receipt.v1",
      card: "example",
      evidence_class: "local_contract",
      execution_environment: "proof",
    }),
    /execution_environment is missing or invalid/,
  );

  const live = materialize(CANONICAL[2].facts).receipt;
  const overClaimed = { ...live, fetch_override_note: true };
  overClaimed.network_observation = { ...live.network_observation, fetch_override: true };
  assert.equal(classify(overClaimed).maxClass, "local_protocol_interop");
  assert.throws(() => declare(overClaimed, undefined, "external_live_endpoint"));
  declare(overClaimed, undefined, "local_protocol_interop");
  declare(overClaimed, undefined, "local_contract");

  const uppercase = materialize(CANONICAL[3].facts).receipt;
  uppercase.cloudflare_os_deployment = {
    control_plane_response: true,
    provider_receipt_sha256: RECEIPT_SHA256.toUpperCase(),
  };
  assert.equal(classify(uppercase).maxClass, "external_live_endpoint");
  assert.throws(() => declare(uppercase, undefined, "cloudflare_os_deployed"));

  const nestedVeto = materialize(CANONICAL[4].facts).receipt;
  nestedVeto.cloudflare_os_deployment = { ...nestedVeto.cloudflare_os_deployment, live: false };
  assert.equal(classify(nestedVeto).maxClass, "local_protocol_interop");
  assert.throws(() => declare(nestedVeto, undefined, "cloudflare_os_agent_exercised"));
  declare(nestedVeto, undefined, "local_protocol_interop");

  const shapedBesideProvider = materialize(CANONICAL[2].facts).receipt;
  shapedBesideProvider.url = "https://cs10-canary.workers.dev";
  shapedBesideProvider.deployment_id = "cs12-cloudflare-os-router-v1";
  assert.equal(classify(shapedBesideProvider).maxClass, "external_live_endpoint");
  assert.throws(() => declare(shapedBesideProvider, undefined, "cloudflare_os_deployed"));

  const sessionWithoutDeployment = materialize(CANONICAL[2].facts).receipt;
  sessionWithoutDeployment.cloudflare_os_agent_session = { provider_issued: true, session_id: "cf-os-session-abc123" };
  assert.equal(classify(sessionWithoutDeployment).maxClass, "external_live_endpoint");
  assert.throws(() => declare(sessionWithoutDeployment, undefined, "cloudflare_os_agent_exercised"));

  const imported = materialize(CANONICAL[4].facts);
  assert.equal(classify(imported.receipt, HANDLER_IMPORT).maxClass, "local_protocol_interop");
  assert.throws(() => declare(imported.receipt, HANDLER_IMPORT, "external_live_endpoint"));
  declare(imported.receipt, HANDLER_IMPORT, "local_contract");
});

test("verification methods stay disjoint from the five integration-evidence classes", () => {
  const evidence = new Set(EVIDENCE_CLASSES);
  const overlap = VERIFICATION_METHODS.filter((method) => evidence.has(method));
  assert.deepEqual(overlap, []);
  for (const className of EVIDENCE_CLASSES) {
    const receipt = {
      schema: "cityscroll.invariant_check.v1",
      run_id: "taxonomy-separation",
      base_sha: "a".repeat(40),
      tested_sha: "b".repeat(40),
      change_key: "cffe12d67e328",
      eligible: true,
      no_rule_reason: null,
      rules: [{
        rule_id: "taxonomy.separation",
        statement: "A verification method is not an integration-evidence class.",
        source_locator: "docs/invariant-verification.md",
        conditions: ["method names and evidence classes are different vocabularies"],
        method: className,
        method_reason: "This fixture asks the validator to reject an evidence class used as a method.",
        tool: { name: "node:test", version: process.versions.node },
        coverage: { domain: "five evidence class names", enumerated_cases: 5 },
        status: "passed",
        positive_controls: [{ name: "unused", outcome: "passed", trace: "not reached" }],
        break_controls: [{
          name: "unused",
          mutation: "unused",
          outcome: "failed_as_expected",
          exit_code: 1,
          restored_rerun: "passed",
          worktree_clean: true,
        }],
        unknowns: ["This fixture only checks the method field."],
        test_locator: { path: "test/os_evidence_classification_invariants.test.mjs", assertion: "method vocabulary" },
        found_first: [],
        also_covers: [],
      }],
      timings: { elapsed_ms: 0, cpu_ms: null, ci_incremental_ms: null, exploration_ms: 0, agent_usage: null },
      reviewer: { status: "pending" },
    };
    const result = validateInvariantCheckReceipt(receipt);
    assert.equal(result.ok, false, className);
    assert.ok(
      result.errors.some((error) => error.includes(`"${className}"`) && error.includes("method")),
      result.errors.join("\n"),
    );
  }
});
