#!/usr/bin/env node
/**
 * Replay a night whose exam step fails, from frozen inputs, with no acquisition and no publication.
 *
 * The step fails for its real reason: the list it reads was last read too long ago. The replay then does what
 * the evening refresh does after a failed step (tools/hold_back_failed_steps.mjs) and answers one question
 * for two ways of running the steps again:
 *
 *   before  only the failed step keeps its previous output. The steps it was built from run again.
 *   after   those steps keep theirs too (stepsToKeep in the rebuild script).
 *
 * Do the pull request's own checks pass on the files each leaves?
 *
 * Then the same night with the reading failed instead, as when the City's site answers 503. The exam files stay
 * the committed ones, and the refresh receipt says the reading failed. `skipped` counts the steps the first
 * pass left out. Every other dataset counts as read that night, so `held_datasets` shows any held back by mistake.
 *
 * Frozen inputs: the committed files and the pinned releases this checkout names by content hash. The exam list
 * differs from the committed one only in its dates, set to a fixed day. One step reads a file the site serves;
 * it keeps its committed output in every pass, so the replay contacts nobody.
 *
 *   node test/helpers/failed_step_replay.mjs --disposable-tree [--write]
 *
 * It needs the pinned inputs restored (tools/hydrate_r2_inputs.mjs --disposable-tree) and no edits to tracked
 * files. Tracked files are put back when it ends.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NIGHT_DATASETS, planHoldBack, stepDatasets } from "../../tools/hold_back_failed_steps.mjs";
import { readRegistry, stepsToKeep } from "../../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import { sha256Hex } from "../../tools/lib/linked_release_generation.mjs";

export const FAILED_STEP_REPLAY_RECEIPT = "test/fixtures/held-input-release/failed-step-replay-receipt.json";
/** Set while the replay runs. The one test that reads the receipt waits, because the receipt is not written yet. */
export const REPLAYING = "CITYSCROLL_FAILED_STEP_REPLAY";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REBUILD = "ops/first-class-refresh/rebuild-committed-read-models.mjs";
const REBUILD_RECEIPT = ".artifacts/first-class-rebuild-receipt.json";
const LIST = "site/data/exam_sources/active_list_summary.json";
const LAST_READ = "2026-12-01T00:00:00.000Z";
const READS_LIVE = "legal-code-search";
const READING = ".artifacts/failed-reading-replay-receipt.json";
const LOGS = ".artifacts/failed-step-replay";
export const REPLAY_INPUTS = Object.freeze([
  LIST,
  "ops/first-class-refresh/committed-read-models.json",
  "ops/first-class-refresh/contracts-awards-release-pin.json",
  "ops/first-class-refresh/lookup-tail-release-pin.json",
  "ops/first-class-refresh/meetings-release-pin.json",
  "ops/first-class-refresh/org-entity-geo-release-pin.json",
]);

export function replayInputs(root = ROOT) {
  return REPLAY_INPUTS.map((file) => {
    const bytes = readFileSync(path.join(root, file));
    return { path: file, sha256: sha256Hex(bytes), bytes: bytes.length };
  });
}

function git(...args) {
  const ran = spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${ran.stderr.trim()}`);
  return ran.stdout;
}

function run(label, args) {
  mkdirSync(path.join(ROOT, LOGS), { recursive: true });
  const log = openSync(path.join(ROOT, LOGS, `${label}.log`), "w");
  try {
    return spawnSync(process.execPath, args, {
      cwd: ROOT, stdio: ["ignore", log, log], env: { ...process.env, CITYSCROLL_VERIFY_TEST_CONCURRENCY: "2", [REPLAYING]: "1" },
    }).status;
  } finally {
    closeSync(log);
  }
}

const receipt = () => JSON.parse(readFileSync(path.join(ROOT, REBUILD_RECEIPT), "utf8"));
const named = (status) => receipt().steps.filter((step) => step.status === status).map((step) => step.id).sort();

function checks(label) {
  run(label, [REBUILD, "--verify-only", "--steps-from", REBUILD_RECEIPT]);
  return receipt().verification.families.map(({ family, status, failure_summary: summary }) => ({
    family,
    status,
    failing_tests: [...new Set([...String(summary || "").matchAll(/^\s*✖ (.*?)(?: \([\d.]+ms\))?$/gm)].map(([, name]) => name)
      .filter((name) => !name.startsWith("failing tests:")))].sort(),
  }));
}

function replay() {
  const text = readFileSync(path.join(ROOT, LIST), "utf8");
  writeFileSync(path.join(ROOT, LIST), text.replace(/"((?:fetched|retrieved|verified|generated|observed)_at)":\s*"[^"]+"/g, `"$1": "${LAST_READ}"`));
  run("first-pass", [REBUILD, "--rebuild-only", "--keep-steps", READS_LIVE]);
  const failed = named("failed");
  // The put-back: the list is not in a commit here, so the committed copy is the one it goes back to.
  git("checkout", "--quiet", "HEAD", "--", ".");
  if (run("pins", ["tools/hydrate_r2_inputs.mjs", "--disposable-tree"]) !== 0) throw new Error("the pinned inputs could not be restored");
  run("second-pass", [REBUILD, "--rebuild-only", "--keep-steps", [READS_LIVE, ...failed].join(",")]);
  const second = { failed: named("failed"), kept: receipt().steps.filter((step) => step.skip_reason === "kept_prior_output" && step.id !== READS_LIVE).map((step) => step.id).sort() };
  const saved = readFileSync(path.join(ROOT, REBUILD_RECEIPT));
  const after = checks("after-checks");
  // What the pass did before: it ran the steps the failed one was built from.
  const registry = readRegistry(ROOT);
  const again = [...stepsToKeep(registry, failed)].filter((id) => !failed.includes(id)).sort();
  for (const id of again) {
    if (run(`before-${id}`, registry.rebuild_sequence.find((step) => step.id === id).command) !== 0) throw new Error(`${id} failed`);
  }
  writeFileSync(path.join(ROOT, REBUILD_RECEIPT), saved);
  return {
    first_pass: { failed },
    after: { ...second, checks: after },
    before: { run_again: again, checks: checks("before-checks") },
  };
}

function failedReading() {
  const { first_class_artifacts: artifacts } = JSON.parse(readFileSync(path.join(ROOT, "site/data/source_contracts.json"), "utf8"));
  const { acquisition_command: command } = artifacts.find(({ id }) => id === "staffing-exams");
  writeFileSync(path.join(ROOT, READING), JSON.stringify({ commands: [{ kind: "acquisition", command, artifact_paths: ["site/data/staffing_exams.json"], status: "failed", exit_code: 1 }] }));
  const pass = (label, keep) => run(label, [REBUILD, "--rebuild-only", "--keep-steps", [READS_LIVE, ...keep].join(","), "--refresh-receipt", READING]);
  pass("reading-first-pass", []);
  const skipped = receipt().steps.filter((step) => step.blocked_by).length;
  const others = NIGHT_DATASETS.map(({ id }) => id).filter((id) => id !== "staffing-exams");
  const { keep: held, hold, unread } = planHoldBack(receipt(), { reads: stepDatasets(readRegistry(ROOT), ROOT), moved: others });
  git("checkout", "--quiet", "HEAD", "--", ".");
  if (run("reading-pins", ["tools/hydrate_r2_inputs.mjs", "--disposable-tree"]) !== 0) throw new Error("the pinned inputs could not be restored");
  pass("reading-second-pass", held);
  const unfinished = receipt().steps.filter((step) => step.status === "failed" || step.blocked_by).map((step) => step.id);
  const kept = receipt().steps.filter((step) => step.skip_reason === "kept_prior_output" && step.id !== READS_LIVE).map((step) => step.id).sort();
  return { first_pass: { skipped, held, held_datasets: [...unread, ...hold] }, after: { unfinished, kept, checks: checks("reading-checks") } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes("--disposable-tree")) throw new Error("pass --disposable-tree: the replay rebuilds files in place");
  if (git("status", "--porcelain=v1", "--untracked-files=no").trim()) throw new Error("tracked files are edited in this tree");
  const inputs = replayInputs();
  let result;
  try {
    result = replay();
    git("checkout", "--quiet", "HEAD", "--", ".");
    if (run("restore-pins", ["tools/hydrate_r2_inputs.mjs", "--disposable-tree"]) !== 0) throw new Error("the pinned inputs could not be restored");
    result.failed_reading = failedReading();
  } finally {
    git("checkout", "--quiet", "HEAD", "--", ".");
  }
  const text = `${JSON.stringify({ schema: "cityscroll.failed_step_replay.v1", inputs, result }, null, 2)}\n`;
  if (process.argv.includes("--write")) writeFileSync(path.join(ROOT, FAILED_STEP_REPLAY_RECEIPT), text);
  process.stdout.write(text);
}
