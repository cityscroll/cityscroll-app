import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
// Only strip repository-redirecting bindings (same list as scrub-hook-exported-git-env.sh);
// keep GIT_CONFIG_* so intentional system-config overrides still reach nested git.
const REPO_REDIRECTING_GIT_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
];
const ISOLATED_GIT_ENV = { ...process.env };
for (const name of REPO_REDIRECTING_GIT_VARS) delete ISOLATED_GIT_ENV[name];

test("shared browser artifact is exact-input cached and every consumer verifies it", () => {
  const workflow = read(".github/workflows/ci.yml");
  const consumer = read(".github/actions/use-site-artifact/action.yml");
  const builder = read(".github/actions/build-site/action.yml");
  const nodePin = read(".node-version").trim();
  const producer = workflow.slice(
    workflow.indexOf("  browser-pr-site:\n"),
    workflow.indexOf("  required-functional-shard:\n"),
  );

  assert.match(nodePin, /^\d+\.\d+\.\d+$/);
  assert.match(producer, /actions\/cache\/restore@v4/);
  assert.match(producer, /actions\/cache\/save@v4/);
  assert.match(producer, /steps\.site-identity\.outputs\.build-input-identity/);
  assert.match(producer, /site_artifact_identity\.mjs verify --commit-sha "\$GITHUB_SHA"/);
  assert.match(producer, /steps\.cached-site\.outputs\.ready != 'true'[\s\S]*?uses: \.\/\.github\/actions\/build-site/);
  assert.match(producer, /name: browser-pr-site-\$\{\{ github\.run_id \}\}/);
  assert.match(producer, /overwrite: true/);
  assert.doesNotMatch(producer, /name: browser-pr-site-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.match(producer, /_site\.sha256/);
  assert.match(producer, /_site\.identity\.json/);
  assert.match(producer, /tar -cf browser-pr-site\.tar _site _site\.sha256 _site\.identity\.json/);
  assert.match(producer, /name: Upload shared verified site artifact[\s\S]*?path: browser-pr-site\.tar\n/);
  assert.match(producer, /node-version-file: \.node-version/);
  assert.doesNotMatch(producer, /node-version:\s*["']?22["']?\s*$/m);

  const consumers = workflow.match(/uses: \.\/\.github\/actions\/use-site-artifact/g) || [];
  assert.equal(consumers.length, 8);
  const runScopedNames = workflow.match(/artifact-name: browser-pr-site-\$\{\{ github\.run_id \}\}/g) || [];
  assert.equal(runScopedNames.length, consumers.length);
  assert.doesNotMatch(workflow, /artifact-name: browser-pr-site-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);

  assert.match(consumer, /actions\/download-artifact@v4/);
  assert.match(consumer, /actions\/cache\/restore@v4/);
  assert.match(consumer, /site_artifact_identity\.mjs verify --commit-sha "\$GITHUB_SHA"/);
  assert.match(consumer, /node-version-file: \.node-version/);
  assert.match(consumer, /refusing rebuild/);
  assert.match(consumer, /Rebuild site after artifact and cache miss/);
  assert.match(consumer, /Verify site digest and exact build identity/);
  assert.match(builder, /node-version-file: \.node-version/);

  // A downloaded run artifact that fails verify must fail closed (no silent rebuild).
  const validateStep = consumer.slice(
    consumer.indexOf("Validate downloaded site artifact"),
    consumer.indexOf("Restore exact-input site cache"),
  );
  assert.match(validateStep, /steps\.download\.outcome.*"success"/);
  assert.match(validateStep, /tar -xf browser-pr-site\.tar\n[\s\S]*?site_artifact_identity\.mjs verify/);
  assert.match(validateStep, /exit 1/);
  assert.doesNotMatch(validateStep, /echo "ready=false".*rebuild/i);
});

test("artifact identity verifies digest, tree, lockfile, tool, and derived build inputs", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cityscroll-site-identity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "worker"));
  mkdirSync(join(directory, "_site"));
  writeFileSync(join(directory, "worker/pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(directory, "_site/index.html"), "<!doctype html><title>Exact</title>\n");
  const git = (...args) => execFileSync("git", args, { cwd: directory, env: ISOLATED_GIT_ENV });
  git("init", "--quiet");
  git("config", "user.name", "CI Artifact Test");
  git("config", "user.email", "ci-artifact@example.invalid");
  git("add", "worker/pnpm-lock.yaml");
  git("commit", "--quiet", "-m", "Add lockfile");

  const tool = join(ROOT, "tools/site_artifact_identity.mjs");
  execFileSync(process.execPath, [tool, "stamp"], { cwd: directory, env: ISOLATED_GIT_ENV });
  execFileSync(process.execPath, [tool, "verify"], { cwd: directory, env: ISOLATED_GIT_ENV });
  const manifest = JSON.parse(readFileSync(join(directory, "_site.identity.json"), "utf8"));
  assert.match(manifest.commit_sha, /^[a-f0-9]{40}$/);
  assert.match(manifest.tree_sha, /^[a-f0-9]{40}$/);
  assert.match(manifest.lockfile.sha256, /^[a-f0-9]{64}$/);
  assert.equal(manifest.tool.version, process.version);
  assert.deepEqual(manifest.build_inputs, {
    source_dir: ".",
    site_dir: "_site",
    review_channel: "",
    refresh_decision_outcomes: "false",
  });
  assert.match(manifest.build_input_identity, /^[a-f0-9]{64}$/);
  assert.match(manifest.site.checksum_manifest_sha256, /^[a-f0-9]{64}$/);

  writeFileSync(join(directory, "_site/index.html"), "tampered\n");
  const tampered = spawnSync(process.execPath, [tool, "verify"], {
    cwd: directory,
    encoding: "utf8",
    env: ISOLATED_GIT_ENV,
  });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /checksum mismatch/);

  writeFileSync(join(directory, "_site/index.html"), "<!doctype html><title>Exact</title>\n");
  writeFileSync(join(directory, "worker/pnpm-lock.yaml"), "lockfileVersion: '8.0'\n");
  const wrongLock = spawnSync(process.execPath, [tool, "verify"], {
    cwd: directory,
    encoding: "utf8",
    env: ISOLATED_GIT_ENV,
  });
  assert.notEqual(wrongLock.status, 0);
  assert.match(wrongLock.stderr, /identity field mismatch\(es\)/);
  assert.match(wrongLock.stderr, /build_input_identity|lockfile/);
});

test("CI workflow Node 22 jobs share the exact .node-version pin", () => {
  const workflow = read(".github/workflows/ci.yml");
  const node22Pins = workflow.match(/node-version:\s*["']?22["']?/g) || [];
  assert.equal(node22Pins.length, 0, "floating node-version: 22 must not remain in CI");
  const filePins = workflow.match(/node-version-file: \.node-version/g) || [];
  assert.ok(filePins.length >= 6, `expected >=6 node-version-file pins, found ${filePins.length}`);
  // The remaining explicit pin is the intentional Node 20 surface elsewhere in CI.
  const explicit = workflow.match(/node-version:\s*["']?\d+/g) || [];
  assert.deepEqual(explicit, ["node-version: 20"]);
});
