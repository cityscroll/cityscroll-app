#!/usr/bin/env node
/**
 * Replay a night that puts its held inputs back, from frozen inputs, with no publication.
 *
 * When the whole-tree checks fail on a night that acquired a held input, the
 * evening publisher puts every held input back to the committed bytes,
 * rebuilds the committed read models and runs the checks once more. This
 * replay answers, offline, the two questions that decide whether that is
 * sound:
 *
 *   1. Is the put-back complete? The rebuild has already derived other files
 *      from the acquired inputs. After the put-back and one more rebuild, the
 *      tracked files and the pinned releases must be the ones a rebuild from
 *      the committed inputs alone leaves. Some files carry the time they were
 *      built, so the committed inputs are rebuilt twice: a file that differs
 *      between those two rebuilds says nothing about the put-back.
 *   2. What does the second pass cost? Each rebuild and each run of the checks
 *      is timed on the machine the replay runs on.
 *
 * Frozen inputs: the pinned releases this checkout names by content hash, and
 * the recorded acquisition of each held input under
 * test/fixtures/held-input-release. Nothing is acquired and nothing is
 * uploaded. The rebuild and the checks are the commands the publisher runs.
 *
 *   node test/helpers/held_input_put_back_replay.mjs --disposable-tree            replay, print the receipt
 *   node test/helpers/held_input_put_back_replay.mjs --disposable-tree --write    replay, rewrite the receipt
 *   node test/helpers/held_input_put_back_replay.mjs --disposable-tree --skip-checks   rebuilds only
 *
 * The replay needs the pinned inputs restored first
 * (tools/hydrate_r2_inputs.mjs --disposable-tree, then
 * tools/build_shared_procurement_read_model.mjs) and a tree with no edits to
 * tracked files. It runs the full rebuild four times and the checks twice,
 * which is hours on a laptop. Tracked files are put back to the committed
 * bytes when it ends; pinned releases and ignored pages are left as the last
 * rebuild wrote them.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HELD_INPUT_RELEASES, HELD_RELEASE_DATASETS } from "../../tools/lib/held_input_release.mjs";
import { RETAINED_PIN_DATASETS, sha256Hex } from "../../tools/lib/linked_release_generation.mjs";
import { ACQUISITIONS, replayInputs } from "./held_input_release_replay.mjs";

export const PUT_BACK_REPLAY_SCHEMA = "cityscroll.held_input_put_back_replay.v1";
export const PUT_BACK_REPLAY_RECEIPT = "test/fixtures/held-input-release/put-back-replay-receipt.json";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REBUILD = "ops/first-class-refresh/rebuild-committed-read-models.mjs";
const REBUILD_RECEIPT = ".artifacts/first-class-rebuild-receipt.json";
const LOGS = ".artifacts/held-input-put-back-replay";
// The resident money snapshot has no recording of its own: the open contracts
// acquisition rebuilds it, and so does the replay.
const SNAPSHOT_BUILDER = "tools/build_money_resident_snapshot.mjs";

/** Every held input the publisher puts back, as the release registry names them. */
export const PUT_BACK_PATHS = Object.freeze(HELD_INPUT_RELEASES.map((row) => row.path).sort());

const RELEASES = [...new Map([...RETAINED_PIN_DATASETS, ...HELD_RELEASE_DATASETS]
  .map((row) => [row.dataset_id, row.path])).entries()].sort(([a], [b]) => a.localeCompare(b));

function git(root, args) {
  const ran = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${String(ran.stderr || "").trim().split("\n")[0]}`);
  return ran.stdout;
}

function hashOf(root, rel) {
  try {
    return sha256Hex(readFileSync(path.join(root, rel)));
  } catch {
    return null;
  }
}

/** Tracked files that differ from HEAD and files Git would add, each by content hash. */
function trackedState(root) {
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const state = new Map();
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const rel = entry.slice(3);
    state.set(rel, hashOf(root, rel));
  }
  return state;
}

function releaseState(root) {
  return new Map(RELEASES.map(([id, rel]) => [id, hashOf(root, rel)]));
}

function differing(a, b) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((key) => (a.get(key) ?? null) !== (b.get(key) ?? null)).sort();
}

function seconds(startedAt) {
  // test-clock: allow-real-clock the replay measures how long each command takes
  return Math.round((Date.now() - startedAt) / 100) / 10;
}

function run(root, label, args, env = {}) {
  mkdirSync(path.join(root, LOGS), { recursive: true });
  const log = openSync(path.join(root, LOGS, `${label}.log`), "w");
  const load = Math.round(os.loadavg()[0] * 10) / 10;
  // test-clock: allow-real-clock the replay measures how long each command takes
  const startedAt = Date.now();
  try {
    const ran = spawnSync(process.execPath, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["ignore", log, log],
    });
    return { status: ran.status, seconds: seconds(startedAt), load_average_at_start: load };
  } finally {
    closeSync(log);
  }
}

function failingTests(summary) {
  const names = new Set();
  for (const raw of String(summary || "").split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("✖ ") || line.includes("failing tests:")) continue;
    names.add(line.slice(2).replace(/\s*\([\d.]+m?s\)\s*$/, ""));
  }
  return [...names].sort();
}

function rebuild(root, label) {
  rmSync(path.join(root, REBUILD_RECEIPT), { force: true });
  const ran = run(root, `${label}-rebuild`, [REBUILD, "--rebuild-only"]);
  const receipt = existsSync(path.join(root, REBUILD_RECEIPT))
    ? JSON.parse(readFileSync(path.join(root, REBUILD_RECEIPT), "utf8"))
    : null;
  console.error(`${label}: rebuild exit ${ran.status} in ${ran.seconds} s`);
  return {
    result: {
      steps: receipt?.total_steps ?? null,
      succeeded: receipt?.succeeded ?? null,
      not_succeeded: (receipt?.steps || []).filter((step) => step.status !== "succeeded")
        .map((step) => `${step.id} (${step.status}${step.skip_reason ? `: ${step.skip_reason}` : ""})`).sort(),
    },
    measured: ran,
  };
}

function checks(root, label) {
  rmSync(path.join(root, REBUILD_RECEIPT), { force: true });
  // The publisher runs the test families two files at a time.
  const ran = run(root, `${label}-checks`, [REBUILD, "--verify-only"], { CITYSCROLL_VERIFY_TEST_CONCURRENCY: "2" });
  const receipt = existsSync(path.join(root, REBUILD_RECEIPT))
    ? JSON.parse(readFileSync(path.join(root, REBUILD_RECEIPT), "utf8"))
    : null;
  console.error(`${label}: checks exit ${ran.status} in ${ran.seconds} s`);
  return {
    result: (receipt?.verification?.families || []).map((family) => ({
      family: family.family,
      status: family.status,
      ...(family.reason ? { reason: family.reason } : {}),
      failing_tests: failingTests(family.failure_summary),
    })),
    measured: ran,
  };
}

function requireCleanTree(root) {
  const dirty = git(root, ["status", "--porcelain=v1", "--untracked-files=no"]).trim();
  if (dirty) throw new Error("tracked files are edited in this tree; the replay puts every tracked file back when it ends");
}

function putTrackedFilesBack(root, states) {
  const touched = [...new Set(states.flatMap((state) => [...state.keys()]))];
  const tracked = new Set(git(root, ["ls-files", "-z"]).split("\0").filter(Boolean));
  const restore = touched.filter((rel) => tracked.has(rel));
  for (let index = 0; index < restore.length; index += 200) {
    git(root, ["checkout", "HEAD", "--", ...restore.slice(index, index + 200)]);
  }
  for (const rel of touched) {
    if (!tracked.has(rel)) rmSync(path.join(root, rel), { force: true });
  }
}

/**
 * The whole replay. `withChecks` false leaves the test families out and
 * answers only whether the put-back is complete.
 */
export function replayPutBack({ root = ROOT, withChecks = true } = {}) {
  requireCleanTree(root);
  const measured = {};
  const states = [];
  try {
    // A rebuild from the committed inputs alone: what a night that acquired
    // no held input leaves.
    const control = rebuild(root, "committed-inputs");
    const controlTracked = trackedState(root);
    const controlReleases = releaseState(root);
    states.push(controlTracked);
    // The same inputs once more. What differs between these two rebuilds is
    // the rebuild's own clock, not anything the night acquired.
    const again = rebuild(root, "committed-inputs-again");
    const againTracked = trackedState(root);
    const againReleases = releaseState(root);
    states.push(againTracked);
    const clockTracked = new Set(differing(againTracked, controlTracked));
    const clockReleases = new Set(differing(againReleases, controlReleases));
    measured.committed_inputs = { rebuild: control.measured, rebuild_again: again.measured };

    // The night's acquisition, from the recordings.
    for (const acquisition of ACQUISITIONS) {
      for (const [rel, fixture] of Object.entries(acquisition.recorded)) {
        writeFileSync(path.join(root, rel), readFileSync(path.join(root, fixture)));
      }
    }
    const snapshot = spawnSync(process.execPath, [SNAPSHOT_BUILDER], { cwd: root, encoding: "utf8" });
    if (snapshot.status !== 0) throw new Error(`${SNAPSHOT_BUILDER} failed: ${String(snapshot.stderr).trim().split("\n")[0]}`);
    const acquired = PUT_BACK_PATHS.filter((rel) => hashOf(root, rel) !== sha256Hex(Buffer.from(git(root, ["show", `HEAD:${rel}`]), "utf8")));

    const first = rebuild(root, "held-inputs-acquired");
    const firstTracked = trackedState(root);
    const firstReleases = releaseState(root);
    states.push(firstTracked);
    const firstChecks = withChecks ? checks(root, "held-inputs-acquired") : null;
    states.push(trackedState(root));
    measured.held_inputs_acquired = { rebuild: first.measured, ...(firstChecks ? { checks: firstChecks.measured } : {}) };

    // The put-back, as the publisher makes it: the committed bytes of every
    // held input. Nothing else is restored; the rebuild has to do the rest.
    git(root, ["checkout", "HEAD", "--", ...PUT_BACK_PATHS]);

    const second = rebuild(root, "held-inputs-put-back");
    const secondTracked = trackedState(root);
    const secondReleases = releaseState(root);
    states.push(secondTracked);
    const secondChecks = withChecks ? checks(root, "held-inputs-put-back") : null;
    states.push(trackedState(root));
    measured.held_inputs_put_back = { rebuild: second.measured, ...(secondChecks ? { checks: secondChecks.measured } : {}) };

    const failingWith = (rows) => new Set((rows || []).flatMap((row) => row.failing_tests.map((name) => `${row.family}: ${name}`)));
    const beforeFailing = failingWith(firstChecks?.result);
    const afterFailing = failingWith(secondChecks?.result);
    return {
      result: {
        committed_inputs: {
          rebuild: control.result,
          tracked_files_rebuilt: controlTracked.size,
          rebuilt_again: {
            rebuild: again.result,
            tracked_files_differing: [...clockTracked].sort(),
            releases_differing: [...clockReleases].sort(),
          },
        },
        held_inputs_acquired: {
          inputs_changed: acquired,
          rebuild: first.result,
          tracked_files_differing_from_committed_rebuild: differing(firstTracked, controlTracked).length,
          releases_differing_from_committed_rebuild: differing(firstReleases, controlReleases),
          ...(firstChecks ? { checks: firstChecks.result } : {}),
        },
        put_back: { paths: [...PUT_BACK_PATHS] },
        held_inputs_put_back: {
          rebuild: second.result,
          tracked_files_differing_from_committed_rebuild: differing(secondTracked, controlTracked).length,
          releases_differing_from_committed_rebuild: differing(secondReleases, controlReleases),
          // The put-back is complete when both of these are empty.
          tracked_files_differing_beyond_a_repeated_rebuild: differing(secondTracked, controlTracked).filter((rel) => !clockTracked.has(rel)),
          releases_differing_beyond_a_repeated_rebuild: differing(secondReleases, controlReleases).filter((id) => !clockReleases.has(id)),
          ...(secondChecks ? {
            checks: secondChecks.result,
            failing_only_with_held_inputs: [...beforeFailing].filter((name) => !afterFailing.has(name)).sort(),
            failing_only_after_put_back: [...afterFailing].filter((name) => !beforeFailing.has(name)).sort(),
          } : {}),
        },
      },
      measured,
    };
  } finally {
    states.push(trackedState(root));
    putTrackedFilesBack(root, states);
  }
}

function isMainEntry() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainEntry()) {
  try {
    const argv = process.argv.slice(2);
    if (!argv.includes("--disposable-tree")) {
      throw new Error("pass --disposable-tree: the replay rebuilds files under site/, worker/, warehouse/ and docs/ in place");
    }
    const inputs = replayInputs(ROOT);
    const { result, measured } = replayPutBack({ withChecks: !argv.includes("--skip-checks") });
    const receipt = {
      schema: PUT_BACK_REPLAY_SCHEMA,
      inputs,
      result,
      // Wall-clock seconds on the machine that ran the replay, with its
      // one-minute load average as each command started. Not compared.
      measured: { machine: `${os.cpus()[0]?.model || "unknown"}, ${os.cpus().length} cores`, ...measured },
    };
    const text = `${JSON.stringify(receipt, null, 2)}\n`;
    if (argv.includes("--write")) {
      writeFileSync(path.join(ROOT, PUT_BACK_REPLAY_RECEIPT), text);
      console.log(`wrote ${PUT_BACK_REPLAY_RECEIPT}`);
    } else {
      process.stdout.write(text);
    }
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
