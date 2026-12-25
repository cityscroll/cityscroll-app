import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { GATED_PIN_INPUTS, GATED_PIN_OUTPUTS } from "../tools/lib/gated_release_outputs.mjs";
import { HELD_INPUT_OWNER, HELD_INPUT_RELEASES, classifyHeldInputs } from "../tools/lib/held_input_release.mjs";
import { RETAINED_PIN_DATASETS, RETAINED_PIN_OWNER, sha256Hex } from "../tools/lib/linked_release_generation.mjs";
import { checkHeldInputRelease, heldInputPinGaps, releasesOwed } from "../tools/release_held_inputs.mjs";
import {
  ACQUIRED_OPEN_CONTRACTS,
  REPLAY_RECEIPT,
  SCHEDULES,
  replaySchedule,
} from "./helpers/held_input_release_replay.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const contracts = JSON.parse(read("site/data/source_contracts.json"));
const scheduledText = SCHEDULES.map(read).join("\n");
const classify = (text) => classifyHeldInputs({
  artifacts: contracts.first_class_artifacts,
  heldInputs: GATED_PIN_INPUTS,
  scheduledText: text,
});
const orphans = (rows) => rows.filter((row) => row.owner === "orphaned").map((row) => row.id).sort();

// The hosted refresh withholds each of these on every run. One with no
// installed schedule is acquired daily, put back daily, and delivered by
// nobody. This list may only shrink: an input added to the hold, or a schedule
// that stops acquiring one, has to name its installed owner first.
const KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE = [
  "community-board-committees",
  "community-board-people",
  "contracts-resident-snapshot",
  "meetings-domain",
  "staffing-hires",
];

test("every input the hosted refresh withholds has an installed schedule, apart from the known gaps", () => {
  const rows = classify(scheduledText);
  assert.equal(rows.length, GATED_PIN_INPUTS.length);
  assert.deepEqual(orphans(rows), KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE);
  assert.equal(rows.find((row) => row.id === "contracts-open").owner, "scheduled");
});

test("open contracts are orphaned again if the warehouse publisher stops selecting them", () => {
  const without = scheduledText.replaceAll("contracts-open", "contracts-absent");
  assert.ok(orphans(classify(without)).includes("contracts-open"));
  // A longer id that merely contains the name does not count as selecting it.
  assert.ok(orphans(classify(without.replaceAll("contracts-absent", "contracts-open-archive"))).includes("contracts-open"));
  // The hold itself is unchanged: the hosted refresh still withholds them.
  assert.ok(GATED_PIN_INPUTS.some((row) => row.artifact_id === "contracts-open"));
});

test("a delivered held input names every pinned release built from it, and each has an installed publisher", () => {
  const retained = new Map(RETAINED_PIN_DATASETS.map((row) => [row.dataset_id, row]));
  for (const row of HELD_INPUT_RELEASES) {
    const held = GATED_PIN_INPUTS.find((input) => input.artifact_id === row.artifact_id);
    assert.ok(held, `${row.artifact_id} is withheld by the hosted refresh`);
    assert.equal(held.path, row.path);
    assert.deepEqual([...row.releases].sort(), [...held.feeds].sort(), `${row.artifact_id} releases every output it feeds`);
    for (const datasetId of row.releases) {
      assert.ok(retained.has(datasetId), `${datasetId} is published by the retained pin step`);
    }
  }
  assert.ok(scheduledText.includes(RETAINED_PIN_OWNER));
});

test("the publisher acquires open contracts before the rebuild and checks the pin after the retained step, before any commit", () => {
  const daily = read("ops/dagster/warehouse-data-pr.sh");
  assert.match(daily, /^open="contracts-open"$/m);
  assert.match(daily, /^selection="[^"\n]*\$open[^"\n]*"$/m);
  const acquired = daily.indexOf('refresh "$open"');
  const rebuilt = daily.indexOf("rebuild-committed-read-models.mjs");
  const retained = daily.lastIndexOf(RETAINED_PIN_OWNER);
  const checked = daily.indexOf(`${HELD_INPUT_OWNER} --check`);
  const committed = daily.indexOf("git commit");
  assert.ok(acquired > 0 && acquired < rebuilt, "acquired before the rebuild");
  assert.ok(retained > rebuilt && checked > retained, "checked after the retained pin step");
  assert.ok(committed > checked, "checked before the commit");
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "held-input-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const RELEASE = RETAINED_PIN_DATASETS.find((row) => row.dataset_id === "agency-constellation-lookup");
const OPEN = "site/data/money_default_open.json";
const pinFor = (bytes) => `${JSON.stringify({
  datasets: [{ dataset_id: RELEASE.dataset_id, release_id: "release-1", files: [{ path: RELEASE.path, sha256: sha256Hex(bytes), bytes: Buffer.byteLength(bytes) }] }],
})}\n`;

test("a moved input owes its release, and the gap closes only when the pin names the rebuilt bytes", () => {
  assert.deepEqual(releasesOwed([]), []);
  assert.deepEqual(releasesOwed([OPEN]), [RELEASE.dataset_id]);

  const stale = tree({ [RELEASE.path]: "rebuilt\n", [RELEASE.pin]: pinFor("previous\n") });
  const current = tree({ [RELEASE.path]: "rebuilt\n", [RELEASE.pin]: pinFor("rebuilt\n") });
  const unbuilt = tree({ [RELEASE.pin]: pinFor("rebuilt\n") });
  const unpinned = tree({ [RELEASE.path]: "rebuilt\n", [RELEASE.pin]: '{"datasets":[]}\n' });
  try {
    assert.deepEqual(heldInputPinGaps({ root: stale, movedPaths: [OPEN] }).map((gap) => gap.reason), ["pin_names_other_bytes"]);
    assert.deepEqual(heldInputPinGaps({ root: current, movedPaths: [OPEN] }), []);
    assert.deepEqual(heldInputPinGaps({ root: unbuilt, movedPaths: [OPEN] }).map((gap) => gap.reason), ["release_not_built"]);
    assert.deepEqual(heldInputPinGaps({ root: unpinned, movedPaths: [OPEN] }).map((gap) => gap.reason), ["no_pin_row"]);
    // Nothing moved, nothing owed, whatever the pin says.
    assert.deepEqual(heldInputPinGaps({ root: stale, movedPaths: [] }), []);
  } finally {
    for (const root of [stale, current, unbuilt, unpinned]) rmSync(root, { recursive: true, force: true });
  }
});

test("the commit check reads what is staged: open contracts staged ahead of the pin are refused", () => {
  const root = tree({ [OPEN]: "committed\n", [RELEASE.path]: "previous\n", [RELEASE.pin]: pinFor("previous\n") });
  const git = (...args) => {
    const ran = spawnSync("git", ["-C", root, "-c", "user.email=held-input-test", "-c", "user.name=Test", ...args], { encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
  };
  try {
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "seed");
    assert.equal(checkHeldInputRelease({ root }).ok, true, "nothing staged");

    writeFileSync(join(root, OPEN), "acquired\n");
    writeFileSync(join(root, RELEASE.path), "rebuilt\n");
    assert.equal(checkHeldInputRelease({ root }).ok, true, "a moved input that is not staged is not about to be committed");

    git("add", OPEN);
    const refused = checkHeldInputRelease({ root });
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.moved_inputs, [OPEN]);
    assert.deepEqual(refused.gaps.map((gap) => [gap.dataset_id, gap.reason, gap.pinned_release]), [[RELEASE.dataset_id, "pin_names_other_bytes", "release-1"]]);
    const cli = spawnSync(process.execPath, [join(ROOT, HELD_INPUT_OWNER), "--check", "--worktree", root], { encoding: "utf8" });
    assert.equal(cli.status, 1);
    assert.equal(JSON.parse(cli.stdout).ok, false);

    writeFileSync(join(root, RELEASE.pin), pinFor("rebuilt\n"));
    assert.equal(checkHeldInputRelease({ root }).ok, true, "the pin names the rebuilt bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the committed replay receipt is the record of this change: frozen input, refusal, then admission", () => {
  const receipt = JSON.parse(read(REPLAY_RECEIPT));
  const acquired = readFileSync(join(ROOT, ACQUIRED_OPEN_CONTRACTS));
  assert.equal(receipt.inputs.acquired_open_contracts.sha256, sha256Hex(acquired));
  assert.equal(receipt.inputs.acquired_open_contracts.bytes, acquired.length);

  assert.ok(receipt.before.installed_schedules.without_one.includes("contracts-open"));
  assert.equal(receipt.after.installed_schedules.without_one.includes("contracts-open"), false);
  assert.equal(
    receipt.before.installed_schedules.with_an_installed_schedule + 1,
    receipt.after.installed_schedules.with_an_installed_schedule,
  );

  const open = receipt.after.open_contracts;
  assert.ok(open.hours_between_generations > open.hard_maximum_age_hours, "the committed file was past its limit when the input was recorded");
  assert.equal(receipt.after.rebuilt_from_committed_open_contracts[RELEASE.dataset_id].pin_names_rebuilt_bytes, true);
  assert.equal(receipt.after.rebuilt_from_acquired_open_contracts[RELEASE.dataset_id].pin_names_rebuilt_bytes, false);
  assert.deepEqual(receipt.after.pull_request_check_on_acquired_open_contracts, {
    with_the_old_pin: "fails",
    with_the_rebuilt_release: "passes",
  });
  const check = receipt.after.commit_check_on_acquired_open_contracts;
  assert.equal(check.before_the_owner_command.commit, "refused");
  assert.equal(check.after_the_owner_command.commit, "allowed");
  assert.deepEqual(check.owner_command.uploads_requested.map((row) => [row.dataset_id, row.expected_previous_release]), [
    [RELEASE.dataset_id, receipt.inputs.pinned_release[RELEASE.dataset_id]],
  ]);
});

test("the schedule half of the replay is recomputed here and matches the gaps this file allows", () => {
  const now = replaySchedule();
  assert.deepEqual(now.without_one, KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE);
  assert.equal(now.withheld_inputs - now.with_an_installed_schedule, KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE.length);
});

test("the agency constellation is one of the releases pull request checks rebuild", () => {
  assert.ok(GATED_PIN_OUTPUTS.some((row) => row.dataset_id === RELEASE.dataset_id && row.freshness_gates.length > 0));
});
