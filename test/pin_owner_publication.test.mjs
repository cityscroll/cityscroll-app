// One publisher owns each pinned release: the evening pin step that advances
// its pin row. The publisher's registry pass, which the scheduler's catalog
// pass runs, leaves those releases alone, so it never puts an earlier
// generation back over a release a step published, and the release a pin row
// names stays the active one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  HELD_RELEASE_DATASETS,
  PIN_PUBLISHING_STEPS,
  pinOwnedReleases,
} from "../tools/lib/held_input_release.mjs";
import { LAND_LINKED_DATASETS, RETAINED_PIN_DATASETS } from "../tools/lib/linked_release_generation.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "test/fixtures/pin-owner-publication");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const receipt = readJson(join(FIXTURES, "replay-receipt.json"));
const commands = readJson(join(FIXTURES, "catalog-pass-commands.json"));

test("every release a pin step publishes has exactly one owner", () => {
  const owners = pinOwnedReleases();
  const rows = [...RETAINED_PIN_DATASETS, ...HELD_RELEASE_DATASETS, ...LAND_LINKED_DATASETS];
  assert.deepEqual([...owners.keys()].sort(), rows.map((row) => row.dataset_id).sort());
  // No release is in two steps' tables, so no step's upload can be refused
  // because another step published the same release.
  assert.equal(new Set(rows.map((row) => row.dataset_id)).size, rows.length);
  for (const step of PIN_PUBLISHING_STEPS) {
    for (const row of step.datasets) assert.equal(owners.get(row.dataset_id), step.owner, row.dataset_id);
  }
});

test("the evening publisher starts every owner", () => {
  const script = readFileSync(join(ROOT, "ops/dagster/warehouse-data-pr.sh"), "utf8");
  for (const owner of new Set(pinOwnedReleases().values())) {
    assert.match(script, new RegExp(`${owner.replaceAll(".", "\\.")}[^\\n]*--propose`), owner);
  }
});

// A store on disk, a tree with one file for a release a pin step owns and one
// for a release no step owns, and the publisher run as a process.
function registryFixture(t) {
  const work = mkdtempSync(join(tmpdir(), "pin-owned-registry-pass-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const [owned, owner] = [...pinOwnedReleases()][0];
  const rows = [owned, "no-pin-step-owns-this"].map((id) => ({ dataset_id: id, tier: "wave4", git_commit: false, paths: [`site/data/${id}.json`] }));
  const write = (generation) => {
    for (const row of rows) {
      const file = join(work, "tree", row.paths[0]);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ dataset_id: row.dataset_id, generation })}\n`);
    }
  };
  write(1);
  writeFileSync(join(work, "registry.json"), JSON.stringify({ datasets: rows }));
  const publisher = (...args) => {
    const receipt = join(work, "receipt.json");
    const run = spawnSync(process.execPath, [
      join(ROOT, "tools/publish_data_release.mjs"),
      "--store-dir", join(work, "store"), "--channel", "production", "--root-dir", join(work, "tree"),
      "--lock-dir", join(work, "lock"), "--observed-at", "2026-12-01T00:00:00.000Z", "--receipt-out", receipt, ...args,
    ], { cwd: ROOT, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return { receipt: readJson(receipt), stderr: run.stderr };
  };
  const active = () => Object.keys(readJson(join(work, "store/channels/production.json")).datasets).sort();
  return { owned, owner, other: rows[1].dataset_id, registry: join(work, "registry.json"), publisher, active, write };
}

test("the registry pass publishes no pin-owned release and says which it left out", (t) => {
  const { owned, owner, other, registry, publisher, active } = registryFixture(t);
  const { receipt, stderr } = publisher("--registry", registry);
  const rows = new Map(receipt.datasets.map((row) => [row.dataset_id, row]));
  assert.deepEqual(rows.get(owned), { dataset_id: owned, changed: false, skipped: "pin_owned", owner });
  // A release no pin step owns is published as before.
  assert.equal(rows.get(other).changed, true);
  assert.match(rows.get(other).release_id, /^\d{8}T\d{6}Z-[a-f0-9]{12}$/);
  assert.deepEqual(active(), [other]);
  assert.match(stderr, new RegExp(`registry pass left 1 pin-owned release\\(s\\) to their pin steps: ${owned}`));
});

test("a pin step still publishes its release by name", (t) => {
  const { owned, registry, publisher, active } = registryFixture(t);
  publisher("--registry", registry);
  const { receipt, stderr } = publisher("--dataset", owned, "--path", `site/data/${owned}.json`);
  assert.equal(receipt.dataset_id, owned);
  assert.equal(receipt.changed, true);
  assert.ok(active().includes(owned));
  assert.doesNotMatch(stderr, /pin-owned/);
});

test("a registry pass told to include pin-owned releases publishes them, as it used to", (t) => {
  const { owned, registry, publisher, active, other } = registryFixture(t);
  const { receipt, stderr } = publisher("--registry", registry, "--include-pin-owned-datasets");
  assert.equal(receipt.datasets.find((row) => row.dataset_id === owned).changed, true);
  assert.deepEqual(active(), [owned, other].sort());
  assert.doesNotMatch(stderr, /pin-owned/);
});

test("the catalog pass leaves pin-owned releases out by rule, not by the names it carries", () => {
  const owned = new Set(pinOwnedReleases().keys());
  // The job's own command still names six of them. The other seventeen were
  // published by every catalog pass until the registry pass left them out.
  assert.equal(commands.command.filter((arg) => owned.has(arg)).length, 6);
  assert.ok(!commands.command.includes("--include-pin-owned-datasets"));
  assert.deepEqual(commands.as_it_was_adds, ["--include-pin-owned-datasets"]);
  assert.equal(receipt.summary.pin_owned_releases, owned.size);
  // Nothing installed asks for the old behaviour.
  for (const file of ["ops/dagster/cityscroll_dagster/assets.py", "ops/dagster/warehouse-data-pr.sh", "ops/first-class-refresh/run-warehouse-refresh.sh"]) {
    assert.doesNotMatch(readFileSync(join(ROOT, file), "utf8"), /--include-pin-owned-datasets/, file);
  }
});

test("the recorded pins and the recorded channel agree except where the catalog pass published", () => {
  for (const row of receipt.state) {
    if (row.group === "in_step") assert.equal(row.pinned_release, row.active_release, row.dataset_id);
    // The catalog pass published the pinned bytes again under its own id.
    if (row.group === "same_bytes_active_under_another_id") assert.equal(row.same_bytes_as_the_pin, true, row.dataset_id);
    if (row.group === "other_bytes_active") assert.equal(row.same_bytes_as_the_pin, false, row.dataset_id);
  }
  assert.deepEqual(receipt.summary.same_bytes_active_under_another_id, [
    "community-board-geography-lookup",
    "people-organizations-read-model",
    "shared-meeting-read-model",
  ]);
  assert.deepEqual(receipt.summary.other_bytes_active, [
    "entity-intelligence-lookup",
    "entity-intelligence-shards-passport-graph",
  ]);
  assert.equal(receipt.summary.in_step.length, 15);
  // The three land releases: the recorded reading of the channel left them out.
  assert.deepEqual(receipt.summary.active_release_not_recorded, LAND_LINKED_DATASETS.map((row) => row.dataset_id));
});

test("the registry pass as it was put the earlier generation back and left the pins behind", () => {
  const { before } = receipt.evening_after_the_catalog_pass;
  const leftOutByName = new Set(commands.command);
  for (const row of before.datasets.filter((entry) => entry.first_evening)) {
    assert.equal(row.first_evening.outcome, "accepted", row.dataset_id);
    const pinned = row.second_evening_expecting_the_pinned_release;
    const active = row.second_evening_expecting_the_active_release;
    if (leftOutByName.has(row.dataset_id)) {
      assert.equal(row.earlier_generation_put_back, false, row.dataset_id);
      assert.equal(row.pin_names_the_active_release, true, row.dataset_id);
      assert.equal(pinned.outcome, "accepted", row.dataset_id);
      continue;
    }
    // Until the branch merged, production served the generation before the
    // one the evening had just published.
    assert.equal(row.earlier_generation_put_back, true, row.dataset_id);
    assert.equal(row.serves_the_first_evenings_release_until_the_merge, false, row.dataset_id);
    // After the merge the same bytes were active under an id no pin names.
    assert.equal(row.pin_names_the_active_release, false, row.dataset_id);
    assert.equal(row.active_before_the_second_evening.slice(-12), row.first_evening.pin_after.slice(-12), row.dataset_id);
    // An upload that expects the pinned release is refused. That is the step
    // whenever it cannot read the channel, and was the step on every night.
    assert.equal(pinned.outcome, "refused", row.dataset_id);
    assert.equal(pinned.refusal, `active release of ${row.dataset_id} changed during acquisition`);
    assert.equal(pinned.pin_after, row.first_evening.pin_after, row.dataset_id);
    // An upload that expects the channel's release is taken.
    assert.equal(active.outcome, "accepted", row.dataset_id);
    assert.equal(active.expected_previous_release, row.active_before_the_second_evening, row.dataset_id);
  }
  assert.equal(before.earlier_generation_put_back.length, 17);
  assert.deepEqual(before.pin_does_not_name_the_active_release, before.earlier_generation_put_back);
  assert.deepEqual(before.second_evening_refused.expecting_the_pinned_release, before.earlier_generation_put_back);
  assert.deepEqual(before.second_evening_refused.expecting_the_active_release, []);
});

test("the registry pass as it is leaves every owned release to its step", () => {
  const { after } = receipt.evening_after_the_catalog_pass;
  for (const row of after.datasets) {
    assert.equal(row.catalog_pass_before_the_branch_merges, "skipped: pin_owned", row.dataset_id);
    assert.equal(row.catalog_pass_after_the_branch_merges, "skipped: pin_owned", row.dataset_id);
    assert.equal(row.earlier_generation_put_back, false, row.dataset_id);
    if (!row.first_evening) continue;
    assert.equal(row.serves_the_first_evenings_release_until_the_merge, true, row.dataset_id);
    assert.equal(row.pin_names_the_active_release, true, row.dataset_id);
    // Either way the step compares, its next upload is taken.
    for (const upload of [row.second_evening_expecting_the_pinned_release, row.second_evening_expecting_the_active_release]) {
      assert.equal(upload.outcome, "accepted", row.dataset_id);
      assert.equal(upload.expected_previous_release, row.first_evening.pin_after, row.dataset_id);
      assert.equal(upload.pin_names_the_active_release, true, row.dataset_id);
    }
  }
  assert.deepEqual(after.earlier_generation_put_back, []);
  assert.deepEqual(after.pin_does_not_name_the_active_release, []);
  assert.deepEqual(after.second_evening_refused, { expecting_the_pinned_release: [], expecting_the_active_release: [] });
  // The catalog pass still publishes what no pin step owns.
  assert.doesNotMatch(after.control_dataset.catalog_pass_before_the_branch_merges, /skipped/);
});

test("the replay reproduces its committed receipt", () => {
  const run = spawnSync(process.execPath, ["test/helpers/pin_owner_publication_replay.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});
