import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HELD_INPUT_RELEASES } from "../tools/lib/held_input_release.mjs";
import { DISTRICT_ACTIVITY_PIN_DATASET, restorePinDataset, sha256Hex } from "../tools/lib/linked_release_generation.mjs";
import { putBackPublishedRelease } from "../tools/release_held_inputs.mjs";
import { PUT_BACK_PATHS, PUT_BACK_REPLAY_RECEIPT, PUT_BACK_REPLAY_SCHEMA } from "./helpers/held_input_put_back_replay.mjs";

const HELD_PATHS = HELD_INPUT_RELEASES.map((row) => row.path);

// ---- The put-back of district activity ---------------------------------------

const PIN = DISTRICT_ACTIVITY_PIN_DATASET.pin;
const row = (datasetId, releaseId, sha) => ({
  dataset_id: datasetId,
  release_id: releaseId,
  files: [{ path: `site/data/${datasetId}.json`, sha256: sha.repeat(64), bytes: 10 }],
});
const pinText = (rows) => `${JSON.stringify({ schema: "fixture", datasets: rows }, null, 2)}\n`;

function withPinnedRepo(check) {
  const root = mkdtempSync(join(tmpdir(), "held-input-put-back-"));
  try {
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "put-back-test");
    git("config", "user.name", "Test");
    execFileSync("mkdir", ["-p", join(root, "ops/first-class-refresh")]);
    writeFileSync(join(root, PIN), pinText([row("sbs-certified", "sbs-1", "a"), row("district-activity", "activity-1", "b")]));
    git("add", ".");
    git("commit", "-q", "-m", "Seed pin");
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The night advanced a sibling row and published district activity, as the
// retained pin step writes a row: on one line.
function advance(root) {
  const committed = readFileSync(join(root, PIN), "utf8");
  const next = pinText([row("sbs-certified", "sbs-2", "c"), row("district-activity", "activity-1", "b")])
    .replace(JSON.stringify(row("district-activity", "activity-1", "b"), null, 2).replace(/\n/g, "\n    "), JSON.stringify(row("district-activity", "activity-2", "d")));
  assert.ok(next.includes('"activity-2"'), "the fixture advanced the district activity row");
  writeFileSync(join(root, PIN), next);
  return committed;
}

const STORE = { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" };
const recorder = (rollbackStatus, calls) => (cmd, args, options) => {
  if (cmd === "git") return { status: 0, stdout: execFileSync("git", args, { encoding: "utf8" }) };
  calls.push({ args, cwd: options.cwd });
  return { status: rollbackStatus };
};

test("district activity is put back in the store and then in its pin row, leaving the other rows", () => {
  withPinnedRepo((root) => {
    const committed = advance(root);
    const calls = [];
    const result = putBackPublishedRelease({ worktree: root, env: STORE, spawn: recorder(0, calls) });
    assert.equal(result.status, "put_back");
    assert.equal(result.published_release_id, "activity-2");
    assert.equal(result.committed_release_id, "activity-1");
    // One rollback, to the release the committed pin names.
    assert.equal(calls.length, 1);
    const { args } = calls[0];
    assert.equal(args[args.indexOf("--rollback") + 1], "district-activity");
    assert.equal(args[args.indexOf("--to-release") + 1], "activity-1");
    assert.equal(args[args.indexOf("--r2-api-bucket") + 1], "fixture-bucket");
    // The row is the committed one, byte for byte; the sibling row keeps this night's release.
    const after = readFileSync(join(root, PIN), "utf8");
    assert.equal(after, committed.replace('"sbs-1"', '"sbs-2"').replace("a".repeat(64), "c".repeat(64)));
  });
});

test("a store that cannot be rolled back leaves the pin row naming what it serves", () => {
  withPinnedRepo((root) => {
    advance(root);
    const before = readFileSync(join(root, PIN), "utf8");
    const failed = putBackPublishedRelease({ worktree: root, env: STORE, spawn: recorder(1, []) });
    assert.deepEqual([failed.status, failed.reason], ["kept", "store_rollback_failed"]);
    assert.equal(readFileSync(join(root, PIN), "utf8"), before);
    const calls = [];
    const noStore = putBackPublishedRelease({ worktree: root, env: {}, spawn: recorder(0, calls) });
    assert.deepEqual([noStore.status, noStore.reason], ["kept", "no_release_store"]);
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(join(root, PIN), "utf8"), before);
  });
});

test("district activity that was not published this night is left alone", () => {
  withPinnedRepo((root) => {
    const calls = [];
    const result = putBackPublishedRelease({ worktree: root, env: STORE, spawn: recorder(0, calls) });
    assert.equal(result.status, "not_published");
    assert.equal(calls.length, 0);
  });
});

test("a pin row is restored from another copy of the document without touching the rest", () => {
  const from = pinText([row("sbs-certified", "sbs-1", "a"), row("district-activity", "activity-1", "b")]);
  const text = pinText([row("sbs-certified", "sbs-2", "c"), row("district-activity", "activity-2", "d")]);
  const restored = restorePinDataset(text, "district-activity", from);
  assert.equal(restored, pinText([row("sbs-certified", "sbs-2", "c"), row("district-activity", "activity-1", "b")]));
  assert.equal(restorePinDataset(text, "absent", from), null);
  assert.equal(restorePinDataset(text, "district-activity", pinText([row("sbs-certified", "sbs-1", "a")])), null);
});

// ---- The recorded replay ------------------------------------------------------

// test/helpers/held_input_put_back_replay.mjs ran the rebuild and the checks
// on frozen inputs and wrote this receipt. Nothing is rebuilt here: the test
// reads what that run found.
test("the recorded replay put every held input back and left what a rebuild of the committed inputs leaves", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const receipt = JSON.parse(readFileSync(join(root, PUT_BACK_REPLAY_RECEIPT), "utf8"));
  assert.equal(receipt.schema, PUT_BACK_REPLAY_SCHEMA);
  // The recordings it replayed are the ones in this tree.
  for (const [rel, recorded] of Object.entries(receipt.inputs.recorded_acquisitions)) {
    const bytes = readFileSync(join(root, recorded.path));
    assert.deepEqual(recorded, { path: recorded.path, sha256: sha256Hex(bytes), bytes: bytes.length }, rel);
  }
  const { committed_inputs: committed, held_inputs_acquired: acquired, put_back: putBack, held_inputs_put_back: after } = receipt.result;
  // Every held input differed from its committed bytes in the replayed night, and every one was put back.
  assert.deepEqual([...PUT_BACK_PATHS], HELD_PATHS.slice().sort());
  assert.deepEqual(acquired.inputs_changed, [...PUT_BACK_PATHS]);
  assert.deepEqual(putBack.paths, [...PUT_BACK_PATHS]);
  for (const pass of [committed, committed.rebuilt_again, acquired, after]) {
    assert.deepEqual(pass.rebuild.not_succeeded, []);
  }
  // The acquired inputs reached the rebuilt files and the releases built from them.
  assert.ok(acquired.tracked_files_differing_from_committed_rebuild > committed.rebuilt_again.tracked_files_differing.length);
  assert.ok(acquired.releases_differing_from_committed_rebuild.includes("district-activity"));
  // After the put-back, nothing differs from a rebuild of the committed
  // inputs except the files that differ between any two rebuilds.
  assert.deepEqual(after.tracked_files_differing_beyond_a_repeated_rebuild, []);
  assert.deepEqual(after.releases_differing_beyond_a_repeated_rebuild, []);
  // The put-back made no check fail that passed with the held inputs in place.
  assert.deepEqual(after.failing_only_after_put_back, []);
  // Each command was timed.
  for (const timing of [
    receipt.measured.committed_inputs.rebuild,
    receipt.measured.held_inputs_acquired.rebuild,
    receipt.measured.held_inputs_acquired.checks,
    receipt.measured.held_inputs_put_back.rebuild,
    receipt.measured.held_inputs_put_back.checks,
  ]) {
    assert.ok(timing.seconds > 0);
  }
});
