import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HELD_RELEASE_DATASETS } from "../tools/lib/held_input_release.mjs";
import { RETAINED_PIN_DATASETS } from "../tools/lib/linked_release_generation.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import {
  putBackSharedReleaseInputs,
  SHARED_RELEASE_INPUTS,
  SHARED_TRACKED_INPUTS,
  takeSharedReleaseInputs,
} from "../tools/take_shared_release_inputs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HUB = "site/data/person_hub_lookup.json";
const PROPERTY = "site/data/property_domain_observations.json";
const REGISTER = "site/data/community_board_budget_register.json";
const REGISTER_PIN = "ops/first-class-refresh/meetings-release-pin.json";

function write(root, rel, value) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), typeof value === "string" ? value : JSON.stringify(value));
}
const text = (root, rel) => readFileSync(join(root, rel), "utf8");
const dated = (at, note) => ({ acquired_at: at, retrieved_at: at, source_generated_at: at, note });

function trees(dir) {
  const [shared, night] = [join(dir, "shared"), join(dir, "night")];
  for (const rel of ["site/data/source_contracts.json", REGISTER_PIN, "ops/first-class-refresh/lookup-tail-release-pin.json"]) {
    mkdirSync(dirname(join(night, rel)), { recursive: true });
    cpSync(join(ROOT, rel), join(night, rel));
  }
  return { shared, night };
}

test("a newer shared copy is in the build, and an older one is not", () => {
  withTempDirSync("shared-inputs-", (dir) => {
    const { shared, night } = trees(dir);
    write(night, HUB, dated("2026-12-13T00:00:00Z", "pinned"));
    write(shared, HUB, dated("2026-12-30T00:00:00Z", "read today"));
    write(night, PROPERTY, dated("2026-12-30T00:00:00Z", "committed"));
    write(shared, PROPERTY, dated("2026-12-10T00:00:00Z", "older"));
    const taken = takeSharedReleaseInputs({ sourceRoot: shared, worktree: night });
    assert.deepEqual(taken, [{ id: "person-hub-lookup", files: [HUB] }]);
    assert.equal(JSON.parse(text(night, HUB)).note, "read today");
    assert.equal(JSON.parse(text(night, PROPERTY)).note, "committed");
    // The same date is the same reading, so a second call takes nothing.
    assert.deepEqual(takeSharedReleaseInputs({ sourceRoot: shared, worktree: night }), []);
  });
});

test("a release with a file missing from the shared copy is left whole", () => {
  withTempDirSync("shared-inputs-", (dir) => {
    const { shared, night } = trees(dir);
    const files = JSON.parse(text(night, REGISTER_PIN)).datasets
      .find((row) => row.dataset_id === "community-board-budget-register").files.map((file) => file.path);
    assert.ok(files.length > 1 && files.includes(REGISTER));
    for (const file of files) write(night, file, dated("2026-11-24T00:00:00Z", "pinned"));
    write(shared, REGISTER, dated("2026-12-29T00:00:00Z", "read today"));
    assert.deepEqual(takeSharedReleaseInputs({ sourceRoot: shared, worktree: night }), []);
    for (const file of files) write(shared, file, dated("2026-12-29T00:00:00Z", "read today"));
    assert.deepEqual(takeSharedReleaseInputs({ sourceRoot: shared, worktree: night }).map((row) => row.files), [files]);
  });
});

test("the files of a night whose checks fail go back byte for byte", () => {
  withTempDirSync("shared-inputs-", (dir) => {
    const { shared, night } = trees(dir);
    write(night, PROPERTY, dated("2026-12-10T00:00:00Z", "committed"));
    write(shared, PROPERTY, dated("2026-12-30T00:00:00Z", "read today"));
    const before = text(night, PROPERTY);
    takeSharedReleaseInputs({ sourceRoot: shared, worktree: night });
    assert.notEqual(text(night, PROPERTY), before);
    assert.deepEqual(putBackSharedReleaseInputs({ worktree: night }).map((row) => row.id), ["property-domain"]);
    assert.equal(text(night, PROPERTY), before);
    assert.deepEqual(putBackSharedReleaseInputs({ worktree: night }), []);
  });
});

// The retained pin step publishes these from the night's own tree. A release that
// is neither read from the shared checkout nor made in that tree would never move.
test("every retained release is taken from the shared checkout or made by the evening refresh", () => {
  const madeInTheEvening = [
    "agency-constellation-lookup",
    "exam-sources",
    "people-organizations-read-model",
    "person-votes-lookup",
    "property-resident-snapshot",
    "shared-meeting-read-model",
    "staffing-exams",
  ];
  assert.deepEqual([...SHARED_RELEASE_INPUTS, ...madeInTheEvening].sort(), RETAINED_PIN_DATASETS.map((row) => row.dataset_id).sort());
  assert.deepEqual([...SHARED_TRACKED_INPUTS], ["property-domain"]);
});

test("a lookup the rebuild writes again is published with the night", () => {
  const committed = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8"));
  const published = new Set(HELD_RELEASE_DATASETS.map((row) => row.path));
  for (const id of ["legislative-matters", "property-cross-domain"]) {
    const step = committed.rebuild_sequence.find((row) => row.id === id);
    for (const output of step.keeps_release_outputs) assert.ok(published.has(output), `${output} has no publisher`);
  }
  assert.ok(published.has("site/data/community_board_budget_requests_lookup.json"));
});
