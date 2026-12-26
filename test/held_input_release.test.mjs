import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { GATED_PIN_INPUTS, GATED_PIN_OUTPUTS, deriveRebuildPinnedInputs } from "../tools/lib/gated_release_outputs.mjs";
import {
  COMMIT_CHECK_ROWS,
  HELD_INPUT_OWNER,
  HELD_INPUT_RELEASES,
  HELD_RELEASE_DATASETS,
  REBUILT_INPUT_RELEASES,
  classifyHeldInputs,
} from "../tools/lib/held_input_release.mjs";
import {
  RETAINED_DERIVED_PINNED_INPUTS,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_OWNER,
  sha256Hex,
} from "../tools/lib/linked_release_generation.mjs";
import { vintageOverrides } from "../tools/refresh_retained_pin_generations.mjs";
import {
  checkHeldInputRelease,
  heldInputPinGaps,
  heldReleaseRows,
  proposeHeldReleases,
  releasesOwed,
} from "../tools/release_held_inputs.mjs";
import {
  ACQUISITIONS,
  BUILDERS,
  BUILT_AT_THE_CLOCK,
  PULL_REQUEST_CHECKS,
  REPLAY_RECEIPT,
  REPLAY_SCHEMA,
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
const KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE = [];
// Delivered by the warehouse publisher because it selects them by id.
const SELECTED_BY_THE_PUBLISHER = [
  "community-board-committees",
  "community-board-people",
  "contracts-open",
  "contracts-resident-snapshot",
  "meetings-domain",
  "staffing-hires",
];

test("every input the hosted refresh withholds has an installed schedule, apart from the known gaps", () => {
  const rows = classify(scheduledText);
  assert.equal(rows.length, GATED_PIN_INPUTS.length);
  assert.deepEqual(orphans(rows), KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE);
  for (const id of SELECTED_BY_THE_PUBLISHER) assert.equal(rows.find((row) => row.id === id).owner, "scheduled", id);
});

for (const id of SELECTED_BY_THE_PUBLISHER) {
  test(`${id} is orphaned again if the warehouse publisher stops selecting it`, () => {
    const without = scheduledText.replaceAll(id, "an-absent-id");
    assert.deepEqual(orphans(classify(without)), [id]);
    // A longer id that merely contains the name does not count as selecting it.
    assert.deepEqual(orphans(classify(without.replaceAll("an-absent-id", `${id}-archive`))), [id]);
    // Nor does a comment that mentions it.
    assert.deepEqual(orphans(classify(`${without}\n  # ${id} is acquired by the hosted refresh\n`)), [id]);
    // The hold itself is unchanged: the hosted refresh still withholds it.
    assert.ok(GATED_PIN_INPUTS.some((row) => row.artifact_id === id));
  });
}

test("a delivered held input names every pinned release built from it, and each has an installed publisher", () => {
  const retained = new Set(RETAINED_PIN_DATASETS.map((row) => row.dataset_id));
  const held = new Set(HELD_RELEASE_DATASETS.map((row) => row.dataset_id));
  for (const row of HELD_INPUT_RELEASES) {
    const input = GATED_PIN_INPUTS.find((entry) => entry.artifact_id === row.artifact_id);
    assert.ok(input, `${row.artifact_id} is withheld by the hosted refresh`);
    assert.equal(input.path, row.path);
    assert.deepEqual([...row.releases].sort(), [...input.feeds].sort(), `${row.artifact_id} releases every output it feeds`);
    for (const datasetId of row.releases) {
      assert.ok(retained.has(datasetId) || held.has(datasetId), `${datasetId} is published by the retained pin step or the held release step`);
    }
  }
  // The held release step publishes only what the retained step does not, and
  // nothing the commit check never reads.
  const owed = new Set(COMMIT_CHECK_ROWS.flatMap((row) => row.releases));
  for (const row of HELD_RELEASE_DATASETS) {
    assert.equal(retained.has(row.dataset_id), false, `${row.dataset_id} has one publisher`);
    assert.ok(owed.has(row.dataset_id), `${row.dataset_id} is built from a path the commit check reads`);
    assert.ok(row.vintage_field, `${row.dataset_id} names where its recorded age is read`);
  }
  assert.ok(scheduledText.includes(RETAINED_PIN_OWNER));
  assert.ok(scheduledText.includes(`${HELD_INPUT_OWNER} --propose`));
});

test("a tracked file the rebuild writes owes the releases built from it, and each has an installed publisher", () => {
  const retained = new Set(RETAINED_PIN_DATASETS.map((row) => row.dataset_id));
  const held = new Set(HELD_RELEASE_DATASETS.map((row) => row.dataset_id));
  const derived = deriveRebuildPinnedInputs();
  for (const row of REBUILT_INPUT_RELEASES) {
    assert.ok(existsSync(join(ROOT, row.path)), `${row.path} is a file of this checkout`);
    for (const datasetId of row.releases) {
      assert.ok(retained.has(datasetId) || held.has(datasetId), `${datasetId} is published by the retained pin step or the held release step`);
    }
  }
  // The hosted refresh withholds the passport graph because the agency entity
  // publication is built from it. The commit check owes at least that.
  const graph = "worker/src/data/passport_ei_graph.json";
  const withheld = derived.find((row) => row.path === graph);
  assert.ok(withheld, "the hosted refresh still withholds the passport graph");
  const owed = releasesOwed([graph]);
  for (const datasetId of withheld.feeds) assert.ok(owed.includes(datasetId), `${graph} owes ${datasetId}`);
  // A domain snapshot owes the entity intelligence lookup beside the releases its own row names.
  // and the releases built from that lookup in turn.
  assert.deepEqual(releasesOwed(["site/data/meetings_domain_observations.json"]).sort(), [
    "agency-constellation-lookup",
    "agency-entity-publication",
    "district-activity",
    "entity-intelligence-lookup",
    "entity-intelligence-shards-passport-graph",
    "process-conformance-lookup",
  ]);
});

test("the held release step runs the retained pin command for exactly its own releases", () => {
  const calls = [];
  const status = proposeHeldReleases({
    worktree: "/tree",
    receiptPath: "/tree/.artifacts/receipt.json",
    spawn: (executable, args, options) => {
      calls.push({ executable, args, cwd: options.cwd });
      return { status: 3 };
    },
  });
  assert.equal(status, 3, "a release that kept its prior generation is reported");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, "/tree");
  assert.deepEqual(calls[0].args, [
    join("/tree", RETAINED_PIN_OWNER),
    "--propose",
    "--source-root", "/tree",
    "--worktree", "/tree",
    "--only", HELD_RELEASE_DATASETS.map((row) => row.dataset_id).join(","),
    "--receipt-out", "/tree/.artifacts/receipt.json",
  ]);
  // A command that could not start is a failure, not a silent pass.
  assert.equal(proposeHeldReleases({ worktree: "/tree", receiptPath: "/r.json", spawn: () => ({ status: null }) }), 1);
});

test("a held release is published with the recorded age its row names, or not at all", () => {
  const board = HELD_RELEASE_DATASETS.find((row) => row.dataset_id === "community-board-constellation-lookup");
  const notice = HELD_RELEASE_DATASETS.find((row) => row.dataset_id === "notice-context-lookup");
  const dated = tree({
    [board.vintage_path]: JSON.stringify({ [board.vintage_field]: "2026-12-25" }),
    [board.path]: "{}",
    [notice.path]: JSON.stringify({ [notice.vintage_field]: "2026-12-25T04:00:00.000Z" }),
  });
  const undated = tree({ [board.path]: "{}", [notice.path]: "{}" });
  try {
    // The board constellation carries no date of its own; the roster it is rebuilt from does.
    assert.deepEqual(vintageOverrides([board, notice], dated, dated), {
      [board.artifact_id]: "2026-12-25",
      [notice.artifact_id]: "2026-12-25T04:00:00.000Z",
    });
    assert.equal(vintageOverrides([board, notice], undated, undated), null);
  } finally {
    for (const root of [dated, undated]) rmSync(root, { recursive: true, force: true });
  }
});

test("the publisher acquires each held input before the rebuild, publishes after it and checks the pins before any commit", () => {
  const daily = read("ops/dagster/warehouse-data-pr.sh");
  const selection = daily.match(/^selection="([^"\n]*)"$/m)[1];
  const names = new Map([...daily.matchAll(/^([a-z_]+)="([a-z0-9-]+)"$/gm)].map(([, name, id]) => [id, name]));
  const rebuilt = daily.indexOf("rebuild-committed-read-models.mjs");
  for (const id of SELECTED_BY_THE_PUBLISHER) {
    const name = names.get(id);
    assert.ok(name, `${id} is named once, as a variable`);
    assert.ok(selection.split(",").includes(`$${name}`), `${id} is in the selection that decides what is due`);
    const acquired = daily.search(new RegExp(`^ *deliver_held "[^"\\n]*\\$${name}[",]`, "m"));
    assert.ok(acquired > 0 && acquired < rebuilt, `${id} is acquired before the rebuild`);
  }
  // The held release step publishes the entity intelligence lookup and its
  // passport graph. It runs, and its releases are checked, before the
  // publisher restores those two from their pins, and the retained pin step,
  // which refuses a derived lookup built from unpinned inputs, runs after.
  const proposed = daily.indexOf(`${HELD_INPUT_OWNER} --propose`);
  const heldChecked = daily.indexOf(`${HELD_INPUT_OWNER} --check --held-releases`);
  const restored = daily.indexOf("hydrate_org_entity_geo_release.mjs --disposable-tree \\\n        --dataset entity-intelligence-lookup");
  const retained = daily.lastIndexOf(RETAINED_PIN_OWNER);
  const checked = daily.indexOf(`${HELD_INPUT_OWNER} --check --worktree`);
  const committed = daily.indexOf("git commit");
  assert.ok(proposed > rebuilt, "held releases are published after the rebuild");
  assert.ok(heldChecked > proposed, "held releases are checked straight after publication");
  assert.ok(restored > heldChecked, "the pinned entity intelligence is restored only after that check");
  assert.ok(retained > restored, "the retained pin step follows the restore");
  assert.ok(checked > retained, "every release is checked after the last publication");
  assert.ok(committed > checked, "checked before the commit");
  for (const inputs of Object.values(RETAINED_DERIVED_PINNED_INPUTS)) {
    for (const input of inputs) {
      assert.ok(HELD_RELEASE_DATASETS.some((row) => row.dataset_id === input.dataset_id && row.path === input.path),
        `${input.dataset_id} is published by the held release step, so the lookup derived from it can be`);
    }
  }
});

test("the check after the held release step reads only the releases that step publishes", () => {
  const held = new Set(HELD_RELEASE_DATASETS.map((row) => row.dataset_id));
  const rows = heldReleaseRows();
  assert.deepEqual(rows.map((row) => row.path), COMMIT_CHECK_ROWS.map((row) => row.path));
  for (const [index, row] of rows.entries()) {
    assert.deepEqual(row.releases, COMMIT_CHECK_ROWS[index].releases.filter((datasetId) => held.has(datasetId)));
  }
  // A staged passport graph owes the constellation too, which only the commit check can read.
  const graph = ["worker/src/data/passport_ei_graph.json"];
  assert.ok(releasesOwed(graph).includes("agency-constellation-lookup"));
  assert.ok(!releasesOwed(graph, rows).includes("agency-constellation-lookup"));
  assert.ok(releasesOwed(graph, rows).includes("entity-intelligence-lookup"));
});

test("the commit check runs whenever any path the owner command knows is staged", () => {
  const daily = read("ops/dagster/warehouse-data-pr.sh");
  const listed = daily.match(/^held_paths=\(\n([^)]*)\)$/m)[1].split("\n").map((line) => line.trim()).filter(Boolean);
  assert.deepEqual([...listed].sort(), [...new Set(COMMIT_CHECK_ROWS.map((row) => row.path))].sort());
  assert.match(daily, /git diff --cached --name-only -- "\$\{held_paths\[@\]\}"/);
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

test("the replay acquires every held input the publisher delivers, from a recorded acquisition", () => {
  const delivered = ACQUISITIONS.flatMap((row) => row.delivers).sort();
  assert.deepEqual(delivered, HELD_INPUT_RELEASES.map((row) => row.artifact_id).sort());
  const paths = new Set(HELD_INPUT_RELEASES.map((row) => row.path));
  for (const acquisition of ACQUISITIONS) {
    for (const [rel, fixture] of Object.entries(acquisition.recorded)) {
      assert.ok(paths.has(rel), `${rel} is a held input`);
      assert.doesNotThrow(() => JSON.parse(read(fixture)), fixture);
    }
  }
  // Every release the commit check reads has its builder in the replay, and
  // every check the hold names for one of those releases is one the replay runs.
  const builders = new Set(BUILDERS);
  const checks = new Set(PULL_REQUEST_CHECKS.map((check) => check.at(-1) === "--check" ? check[0] : check.at(-1)));
  const owed = new Set(COMMIT_CHECK_ROWS.flatMap((row) => row.releases));
  for (const output of GATED_PIN_OUTPUTS.filter((row) => owed.has(row.dataset_id))) {
    assert.ok(builders.has(output.builder), `${output.builder} is replayed`);
    assert.ok(output.freshness_gates.some((gate) => checks.has(gate)), `${output.dataset_id} has a replayed check`);
  }
  // The entity intelligence step and the publication built from its graph are
  // replayed with the checks that compare their releases with tracked files.
  for (const builder of ["tools/build_entity_intelligence.mjs", "tools/build_agency_entity_publication.mjs"]) {
    assert.ok(builders.has(builder), `${builder} is replayed`);
  }
  assert.ok(checks.has("tools/build_agency_entity_publication.mjs"));
  assert.ok(checks.has("test/cross_domain_object_links.test.mjs"));
});

test("the committed replay receipt is the record of this change: frozen inputs, refusal, then admission, for every held input", () => {
  const receipt = JSON.parse(read(REPLAY_RECEIPT));
  assert.equal(receipt.schema, REPLAY_SCHEMA);
  for (const acquisition of ACQUISITIONS) {
    for (const [rel, fixture] of Object.entries(acquisition.recorded)) {
      const bytes = readFileSync(join(ROOT, fixture));
      assert.deepEqual(receipt.inputs.recorded_acquisitions[rel], { path: fixture, sha256: sha256Hex(bytes), bytes: bytes.length });
    }
  }

  // Before this change five withheld inputs had no installed schedule. Now none does.
  const { before, after } = receipt;
  assert.equal(before.installed_schedules.without_one.length, 5);
  assert.deepEqual(after.installed_schedules.without_one, []);
  assert.equal(after.installed_schedules.with_an_installed_schedule, after.installed_schedules.withheld_inputs);
  assert.equal(
    before.installed_schedules.with_an_installed_schedule + before.installed_schedules.without_one.length,
    after.installed_schedules.with_an_installed_schedule,
  );
  for (const id of before.installed_schedules.without_one) {
    assert.ok(Object.values(after.acquisitions).some((row) => row.delivers.includes(id)), `${id} is replayed`);
  }

  assert.deepEqual(after.pull_request_checks_failing_before_any_acquisition, []);

  // Whatever a rebuild moves, the commit is refused while a release the moved
  // paths owe is off its pin, the owner commands publish each such release
  // from the pinned generation, and the commit is then allowed. A pull request
  // then restores the old bytes of every release they did not publish, and
  // none of its checks fails.
  const admitted = (id, row) => {
    const check = row.commit_check;
    const owed = releasesOwed(check.paths_the_check_reads_that_moved).sort();
    const stale = check.before_the_owner_commands.releases_not_pinned_at_rebuilt_bytes;
    assert.equal(check.before_the_owner_commands.commit, "refused", id);
    assert.ok(stale.length > 0 && stale.every((dataset) => owed.includes(dataset)), id);
    assert.deepEqual(check.owner_commands.gaps, [], id);
    // The constellation's inputs are off their pins until the held release
    // step publishes them, and pinned once it has.
    assert.ok(check.owner_commands.unpinned_inputs_of_derived_lookups.before_the_held_release_step.length > 0, id);
    assert.deepEqual(check.owner_commands.unpinned_inputs_of_derived_lookups.after_it, [], id);
    assert.equal(check.owner_commands.retained_pin_step, "proposed", id);
    assert.equal(check.owner_commands.held_release_step, "proposed", id);
    const uploads = new Map(check.owner_commands.uploads_requested.map((upload) => [upload.dataset_id, upload]));
    for (const dataset of stale) {
      assert.equal(uploads.get(dataset)?.expected_previous_release, receipt.inputs.pinned_releases[dataset], `${id}: ${dataset}`);
    }
    assert.deepEqual(check.after_the_owner_commands, { releases_not_pinned_at_rebuilt_bytes: [], commit: "allowed" }, id);
    assert.ok(row.pull_request_checks.failing_with_the_old_pins.length > 0, id);
    assert.deepEqual(row.pull_request_checks.failing_with_the_pins_the_owner_commands_advanced, [], id);
    return { owed, stale, uploads };
  };

  // The rebuild alone already moves the passport graph and the releases built
  // beside it, with nothing acquired.
  const alone = after.rebuilt_from_committed_inputs;
  assert.ok(alone.commit_check.paths_the_check_reads_that_moved.includes("worker/src/data/passport_ei_graph.json"));
  assert.ok(alone.pull_request_checks.failing_with_the_old_pins.includes("tools/build_agency_entity_publication.mjs --check"));
  admitted("the rebuild alone", alone);

  assert.deepEqual(Object.keys(after.acquisitions), ACQUISITIONS.map((row) => row.id));
  for (const [id, row] of Object.entries(after.acquisitions)) {
    const paths = HELD_INPUT_RELEASES.filter((held) => row.delivers.includes(held.artifact_id)).map((held) => held.path);
    for (const rel of paths) assert.ok(row.commit_check.paths_the_check_reads_that_moved.includes(rel), `${id}: ${rel} moved`);
    assert.ok(Date.parse(row.input.acquired) > Date.parse(row.input.committed), `${id} was recorded after the committed file`);
    const { owed, stale, uploads } = admitted(id, row);
    for (const dataset of releasesOwed(paths)) assert.ok(owed.includes(dataset), `${id}: ${dataset}`);
    assert.deepEqual(Object.keys(row.releases_rebuilt_from_the_acquisition).sort(), owed, id);
    assert.deepEqual(stale, owed.filter((dataset) => !row.releases_rebuilt_from_the_acquisition[dataset].pin_names_rebuilt_bytes), id);
    for (const dataset of stale.filter((entry) => !BUILT_AT_THE_CLOCK.has(entry))) {
      assert.ok(uploads.get(dataset).observed_at, `${id}: ${dataset} is published with a recorded age`);
    }
  }
});

test("the schedule half of the replay is recomputed here and matches the gaps this file allows", () => {
  const now = replaySchedule();
  assert.deepEqual(now.without_one, KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE);
  assert.equal(now.withheld_inputs - now.with_an_installed_schedule, KNOWN_WITHOUT_AN_INSTALLED_SCHEDULE.length);
});

test("the agency constellation is one of the releases pull request checks rebuild", () => {
  assert.ok(GATED_PIN_OUTPUTS.some((row) => row.dataset_id === RELEASE.dataset_id && row.freshness_gates.length > 0));
});
