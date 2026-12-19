import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  D1_PUBLICATION_RECEIPT_SCHEMA,
  D1_PUBLICATION_STATE_SCHEMA,
  computeDeployFingerprint,
  decidePublication,
  publisherOwner,
  resolveFingerprintInputs,
} from "../tools/d1_deploy_fingerprint.mjs";
import {
  normalizedExecutables,
  parseWorkflowText,
} from "../tools/check_github_workflows_yaml.mjs";

const ROOT = new URL("../", import.meta.url);
const FIXTURE = new URL("fixtures/d1rc-01/", import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), "utf8");

test("deploy fingerprint is deterministic and changes with source, builder, or schema bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "cityscroll-d1rc-01-"));
  try {
    cpSync(FIXTURE, root, { recursive: true });
    const inputs = ["source", "builder.mjs", "schema.sql"];
    const first = computeDeployFingerprint({ root, inputPaths: inputs });
    const reordered = computeDeployFingerprint({ root, inputPaths: [...inputs].reverse() });
    assert.equal(first.fingerprint, reordered.fingerprint);
    assert.deepEqual(first.files, ["builder.mjs", "schema.sql", "source/model.json"]);

    writeFileSync(join(root, "source/model.json"), '{"rows":[{"id":"fixture-1","payload":"changed"}]}\n');
    const changedSource = computeDeployFingerprint({ root, inputPaths: inputs });
    assert.notEqual(changedSource.fingerprint, first.fingerprint);

    writeFileSync(join(root, "source/model.json"), readFileSync(new URL("source/model.json", FIXTURE)));
    writeFileSync(join(root, "builder.mjs"), 'export const buildVersion = "fixture-v2";\n');
    const changedBuilder = computeDeployFingerprint({ root, inputPaths: inputs });
    assert.notEqual(changedBuilder.fingerprint, first.fingerprint);

    writeFileSync(join(root, "builder.mjs"), readFileSync(new URL("builder.mjs", FIXTURE)));
    writeFileSync(join(root, "schema.sql"), "CREATE TABLE read_model_v2 (id TEXT PRIMARY KEY);\n");
    const changedSchema = computeDeployFingerprint({ root, inputPaths: inputs });
    assert.notEqual(changedSchema.fingerprint, first.fingerprint);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unchanged published fingerprint emits an explicit zero-write skip receipt", () => {
  const fingerprint = "a".repeat(64);
  const root = mkdtempSync(join(tmpdir(), "cityscroll-d1rc-01-receipt-"));
  try {
    const state = join(root, "published.json");
    const receipt = join(root, "receipt.json");
    const output = join(root, "github-output.txt");
    const policy = join(root, "policy.json");
    writeFileSync(policy, JSON.stringify({ publisher: { owner: "app" } }));
    writeFileSync(state, `${JSON.stringify({
      schema: D1_PUBLICATION_STATE_SCHEMA,
      status: "published",
      fingerprint,
    })}\n`);
    const result = spawnSync(process.execPath, [
      "tools/d1_deploy_fingerprint.mjs",
      "decide",
      "--policy", policy,
      "--fingerprint", fingerprint,
      "--state", state,
      "--force", "false",
      "--receipt", receipt,
      "--github-output", output,
    ], { cwd: fileURLToPath(ROOT), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(readFileSync(output, "utf8"), /^should-publish=false$/m);
    assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), {
      schema: D1_PUBLICATION_RECEIPT_SCHEMA,
      fingerprint,
      previous_fingerprint: fingerprint,
      decision: "skip",
      reason: "fingerprint_unchanged",
      operator_bypass: false,
      d1_writes: { commands: 0, rows: 0 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("operator bypass publishes an unchanged fingerprint", () => {
  const fingerprint = "b".repeat(64);
  const result = decidePublication({
    fingerprint,
    priorState: { status: "published", fingerprint },
    force: true,
  });
  assert.equal(result.shouldPublish, true);
  assert.equal(result.receipt.reason, "operator_bypass");
  assert.equal(result.receipt.operator_bypass, true);
});

test("a deploy writes no read-model rows once the data plane is the publisher", () => {
  const fingerprint = "b".repeat(64);
  const changed = { status: "published", fingerprint: "c".repeat(64) };
  for (const priorState of [null, changed, { status: "published", fingerprint }]) {
    const result = decidePublication({ fingerprint, priorState, owner: "data" });
    assert.equal(result.shouldPublish, false);
    assert.equal(result.receipt.decision, "skip");
    assert.equal(result.receipt.reason, "data_plane_owned");
    assert.deepEqual(result.receipt.d1_writes, { commands: 0, rows: 0 });
  }
  // The explicit operator force is the manual way back.
  const forced = decidePublication({ fingerprint, priorState: changed, owner: "data", force: true });
  assert.equal(forced.shouldPublish, true);
  assert.equal(forced.receipt.reason, "operator_bypass");
  // The incumbent owner decides exactly as before.
  assert.equal(decidePublication({ fingerprint, priorState: changed, owner: "app" }).receipt.reason, "fingerprint_changed");
  assert.equal(decidePublication({ fingerprint, priorState: changed }).shouldPublish, true);
  assert.throws(() => decidePublication({ fingerprint, priorState: changed, owner: "both" }), /invalid D1 publisher owner/);
});

test("the checked-in release policy names the data plane as the read-model publisher", () => {
  assert.equal(publisherOwner(), "data");
  const root = mkdtempSync(join(tmpdir(), "cityscroll-d1rc-01-owner-"));
  try {
    const path = join(root, "policy.json");
    writeFileSync(path, JSON.stringify({ publisher: { owner: "data" } }));
    assert.equal(publisherOwner(path), "data");
    writeFileSync(path, JSON.stringify({ publisher: { owner: "nobody" } }));
    assert.throws(() => publisherOwner(path), /names no publisher owner/);
    writeFileSync(path, "{}");
    assert.throws(() => publisherOwner(path), /names no publisher owner/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a later model manifest can extend the deploy fingerprint without becoming a d1-01 dependency", async () => {
  const root = mkdtempSync(join(tmpdir(), "cityscroll-d1rc-01-extension-"));
  try {
    mkdirSync(join(root, "tools"), { recursive: true });
    mkdirSync(join(root, "worker"), { recursive: true });
    writeFileSync(join(root, "builder.mjs"), "export const version = 1;\n");
    writeFileSync(join(root, "worker/d1-read-models.manifest.json"), '{"version":1}\n');
    writeFileSync(
      join(root, "tools/d1_manifest.mjs"),
      'export function deployFingerprintInputs() { return ["worker/d1-read-models.manifest.json"]; }\n',
    );
    const inputs = await resolveFingerprintInputs({ root, baseInputs: ["builder.mjs"] });
    assert.deepEqual(inputs, [
      "builder.mjs",
      "tools/d1_manifest.mjs",
      "worker/d1-read-models.manifest.json",
    ]);
    const first = computeDeployFingerprint({ root, inputPaths: inputs });
    writeFileSync(join(root, "worker/d1-read-models.manifest.json"), '{"version":2}\n');
    const changed = computeDeployFingerprint({ root, inputPaths: inputs });
    assert.notEqual(changed.fingerprint, first.fingerprint);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workflow gates every D1 mutation without gating the Worker deploy", () => {
  const workflow = read(".github/workflows/deploy-worker.yml");
  assert.match(workflow, /force_d1_publication:[\s\S]*type: boolean/);
  assert.match(workflow, /id: d1-publication-gate/);
  assert.match(workflow, /fingerprint_unchanged/);
  assert.match(workflow, /kv key get d1-publication:state:v1/);
  assert.match(workflow, /kv key put d1-publication:state:v1/);

  // Schema migrations run on every Deploy worker run and stay decoupled from the
  // publication fingerprint / prior-snapshot / generation-fence path.
  const migrationsStart = workflow.indexOf("- name: Apply D1 migrations");
  assert.ok(migrationsStart >= 0, "Apply D1 migrations step is missing");
  const migrationsEnd = workflow.indexOf("\n      - name:", migrationsStart + 1);
  const migrationsStep = workflow.slice(migrationsStart, migrationsEnd === -1 ? undefined : migrationsEnd);
  assert.match(migrationsStep, /d1 migrations apply crol-notices --remote/);
  assert.doesNotMatch(migrationsStep, /d1-publication-gate|d1-prior-snapshot|d1-generation-claim/);
  assert.ok(
    migrationsStart < workflow.indexOf("- name: Compute D1 deploy fingerprint"),
    "Apply D1 migrations must precede the deploy fingerprint step",
  );

  const d1Steps = [
    "Verify bounded D1 publication plan",
    "Publish and verify bounded D1 delta",
    "Record published D1 fingerprint",
  ];
  for (const [index, name] of d1Steps.entries()) {
    const start = workflow.indexOf(`- name: ${name}`);
    const next = workflow.indexOf("\n      - name:", start + 1);
    const step = workflow.slice(start, next === -1 ? undefined : next);
    assert.ok(start >= 0, `${name} step is missing`);
    assert.match(step, /if: steps\.d1-publication-gate\.outputs\.should-publish == 'true'/, `${name} is not gated`);
    if (index < 2) assert.match(step, /(?:d1_bounded_publisher|d1_production_delta)/);
  }

  const abandonStart = workflow.indexOf("- name: Abandon incomplete D1 generation claim");
  assert.ok(abandonStart >= 0, "incomplete-claim abandon step is missing");
  const abandonEnd = workflow.indexOf("\n      - name:", abandonStart + 1);
  const abandonStep = workflow.slice(abandonStart, abandonEnd === -1 ? undefined : abandonEnd);
  assert.match(abandonStep, /if: always\(\) && steps\.d1-generation-claim\.outputs\.claimed == 'true'/);
  assert.match(abandonStep, /d1_generation_fence\.mjs abandon/);

  const parsedWorkflow = parseWorkflowText(workflow, { filename: "deploy-worker.yml" })[0];
  const workerDeploy = parsedWorkflow.jobs.deploy.steps.find((step) => step.name === "Deploy");
  assert.ok(workerDeploy, "Worker deploy step is missing");
  assert.equal(workerDeploy.if, undefined, "Worker deploy must not be gated by D1 publication");
  const deployCommands = normalizedExecutables(workerDeploy.run);
  assert.ok(
    deployCommands.some((argv) => argv[0] === "npx" && argv[1] === "wrangler@4.126.0" && argv[2] === "deploy"),
    "inactive enforcement must retain the ordinary Worker deploy",
  );
  assert.ok(
    deployCommands.some((argv) => argv[0] === "npx" && argv[1] === "wrangler@4.126.0"
      && argv[2] === "versions" && argv[3] === "deploy"),
    "active enforcement must promote the measured Worker version",
  );
});

// The two tests below run the deploy fingerprint against the REAL repository
// root rather than a synthetic fixture. The fixture test above passes even when
// tools/d1_manifest.mjs exports an incompatible `deployFingerprintInputs`,
// because the fixture supplies its own module — so only these catch a contract
// drift between tools/d1_deploy_fingerprint.mjs and tools/d1_manifest.mjs, which
// otherwise surfaces for the first time in the production deploy.
test("the deploy fingerprint resolves this repository's real manifest inputs", async () => {
  const inputs = await resolveFingerprintInputs({ root: fileURLToPath(ROOT) });
  assert.ok(inputs.includes("worker/d1-read-models.manifest.json"), "manifest is not a fingerprint input");
  assert.ok(inputs.includes("tools/d1_manifest.mjs"), "manifest module is not a fingerprint input");
  assert.ok(inputs.every((path) => typeof path === "string" && path), "inputs must be non-empty strings");
});

test("the deploy fingerprint command succeeds against this repository", () => {
  const outputDir = mkdtempSync(join(tmpdir(), "cityscroll-d1rc-01-cli-"));
  try {
    const outputPath = join(outputDir, "github-output");
    writeFileSync(outputPath, "");
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("tools/d1_deploy_fingerprint.mjs", ROOT)), "fingerprint", "--github-output", outputPath],
      { cwd: fileURLToPath(ROOT), encoding: "utf8" },
    );
    assert.equal(result.status, 0, `fingerprint command failed:\n${result.stderr}`);
    assert.match(readFileSync(outputPath, "utf8"), /^fingerprint=[a-f0-9]{64}$/m);
    assert.match(JSON.parse(result.stdout).fingerprint, /^[a-f0-9]{64}$/);
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
});
