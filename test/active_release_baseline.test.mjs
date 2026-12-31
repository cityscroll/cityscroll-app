// An evening publishing step replaces the release the channel has active.
//
// The steps used to tell the publisher to expect the release their pin names.
// The catalog publication replaces these releases too and writes no pin, and a
// run whose pull request does not merge leaves its upload active with the old
// pin on main. Either way the pin's id stops being the active one and the
// publisher refuses every later upload. These tests hold the rule that
// replaced it: compare with the channel, read just before publishing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { expectedPrevious, readBaseline, replacingTheActiveRelease } from "../tools/lib/active_release_baseline.mjs";
import { ACTIVE_RELEASES_SCHEMA } from "../tools/read_active_releases.mjs";
import { PUBLISH_WAIT_MS } from "../tools/refresh_linked_land_generation.mjs";
import { runRetainedPinPropose } from "../tools/refresh_retained_pin_generations.mjs";
import { channelKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const READER = join(ROOT, "tools/read_active_releases.mjs");
const PIN = "ops/first-class-refresh/lookup-tail-release-pin.json";
const LOOKUP = "site/data/example_lookup.json";
const DATASET = "example-lookup";

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function inTemp(name, run) {
  const root = mkdtempSync(join(tmpdir(), `${name}-`));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeChannel(storeDir, datasets) {
  const file = join(storeDir, channelKeyFor("production"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ datasets }));
}

function runReader(storeDir, datasets, out) {
  return spawnSync(process.execPath, [READER, "--store-dir", storeDir, "--datasets", datasets, "--out", out], { encoding: "utf8" });
}

test("the reader writes the release the channel has active for each named dataset", () => {
  inTemp("active-releases", (root) => {
    const out = join(root, "out/active.json");
    writeChannel(join(root, "store"), {
      "district-activity": { release_id: "20261217T125259Z-754fcabfc973" },
      "notice-context-lookup": { release_id: "20261213T152028Z-4a40b1883486" },
    });
    const ran = runReader(join(root, "store"), "district-activity,never-published", out);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), {
      schema: ACTIVE_RELEASES_SCHEMA,
      channel: "production",
      datasets: { "district-activity": "20261217T125259Z-754fcabfc973", "never-published": null },
    });
  });
});

test("the reader fails, and writes nothing, when the channel has no document or no dataset is named", () => {
  inTemp("active-releases-empty", (root) => {
    const out = join(root, "active.json");
    mkdirSync(join(root, "store"), { recursive: true });
    assert.notEqual(runReader(join(root, "store"), "district-activity", out).status, 0);
    writeChannel(join(root, "store"), {});
    assert.notEqual(runReader(join(root, "store"), "", out).status, 0);
    assert.throws(() => readFileSync(out));
  });
});

test("a step expects the channel's release, and the pin's only when the channel could not be read", () => {
  assert.equal(expectedPrevious({ a: "active-a" }, "a", "pinned-a"), "active-a");
  assert.equal(expectedPrevious({ a: null }, "a", "pinned-a"), null, "no active release: nothing to expect");
  assert.equal(expectedPrevious(null, "a", "pinned-a"), "pinned-a");
  assert.equal(expectedPrevious({ b: "active-b" }, "a", "pinned-a"), "pinned-a", "a dataset the read did not cover");
  assert.equal(expectedPrevious(null, "a", undefined), null);
});

test("the baseline is what the reader wrote, and nothing when it fails or writes something else", () => {
  inTemp("active-baseline", (root) => {
    const request = { worktree: root, env: {}, r2: ["--r2-api-bucket", "fixture"], datasetIds: ["a", "b"] };
    const seen = [];
    const answered = readBaseline({
      ...request,
      spawn(_executable, args) {
        seen.push(args);
        writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ datasets: { a: "active-a", b: null } }));
        return { status: 0 };
      },
    });
    assert.deepEqual(answered, { a: "active-a", b: null });
    assert.equal(seen.length, 1);
    assert.equal(seen[0][0], join(root, "tools/read_active_releases.mjs"));
    assert.deepEqual(seen[0].slice(1, 3), ["--r2-api-bucket", "fixture"]);
    assert.equal(seen[0][seen[0].indexOf("--datasets") + 1], "a,b");

    assert.equal(readBaseline({ ...request, spawn: () => ({ status: 1 }) }), null);
    assert.equal(readBaseline({ ...request, spawn: () => ({ status: 0 }) }), null, "a stale file from an earlier read is not used");
    assert.equal(readBaseline({ ...request, r2: null, spawn: () => assert.fail("no store to read") }), null);
    assert.equal(readBaseline({ ...request, datasetIds: [], spawn: () => assert.fail("nothing to read") }), null);
  });
});

// One dataset whose rebuilt file differs from the bytes its pin names, on a
// channel where another publisher has replaced the pinned release. The
// stand-in publisher refuses as tools/publish_data_release.mjs does.
function proposeAgainst({ root, active, readActive }) {
  const source = join(root, "source");
  const work = join(root, "work");
  const pinned = JSON.stringify({ generated_at: "2026-12-13T00:00:00.000Z", rows: 1 });
  const rebuilt = JSON.stringify({ generated_at: "2026-12-23T00:00:00.000Z", rows: 2 });
  for (const dir of [join(source, "site/data"), join(work, "ops/first-class-refresh")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(source, LOOKUP), rebuilt);
  writeFileSync(join(work, PIN), `${JSON.stringify({
    datasets: [{
      dataset_id: DATASET,
      release_id: "pinned-release",
      files: [{ path: LOOKUP, sha256: sha256Hex(pinned), bytes: Buffer.byteLength(pinned) }],
    }],
  }, null, 2)}\n`);
  const expected = [];
  const publisher = (_executable, args) => {
    const previous = args.includes("--expected-previous-release") ? args[args.indexOf("--expected-previous-release") + 1] : null;
    expected.push(previous);
    if (previous && previous !== active) return { status: 1 };
    writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
      dataset_id: DATASET, release_id: "rebuilt-release", previous_release_id: active, changed: true,
    }));
    return { status: 0 };
  };
  const decision = runRetainedPinPropose({
    sourceRoot: source,
    worktree: work,
    datasets: [{ artifact_id: DATASET, dataset_id: DATASET, pin: PIN, path: LOOKUP }],
    companions: [],
    vintages: { [DATASET]: "2026-12-23T00:00:00.000Z" },
    env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
    spawn: readActive ? replacingTheActiveRelease({ spawn: publisher, datasetIds: [DATASET], readActive }) : publisher,
  });
  const row = JSON.parse(readFileSync(join(work, PIN), "utf8")).datasets[0];
  return { decision, expected, pinnedRelease: row.release_id };
}

test("compared with the pin, an upload is refused once another publisher has replaced the pinned release", () => {
  inTemp("baseline-pin", (root) => {
    const { decision, expected, pinnedRelease } = proposeAgainst({ root, active: "replaced-by-another-publisher" });
    assert.deepEqual(expected, ["pinned-release"]);
    assert.equal(decision.status, "gap");
    assert.deepEqual(decision.gaps, [{ dataset_id: DATASET, reason: "upload_failure" }]);
    assert.equal(pinnedRelease, "pinned-release", "the pin stays behind");
  });
});

test("compared with the channel, the same upload is accepted and the pin advances", () => {
  inTemp("baseline-channel", (root) => {
    const asked = [];
    const { decision, expected, pinnedRelease } = proposeAgainst({
      root,
      active: "replaced-by-another-publisher",
      readActive(request) {
        asked.push(request);
        return { [DATASET]: "replaced-by-another-publisher" };
      },
    });
    assert.equal(asked.length, 1, "read once");
    assert.deepEqual(asked[0].datasetIds, [DATASET]);
    assert.equal(asked[0].worktree, join(root, "work"));
    assert.deepEqual(asked[0].r2, ["--r2-api-bucket", "fixture-bucket", "--channel", "production", "--lock-wait-ms", String(PUBLISH_WAIT_MS)], "the store the step gave the publisher");
    assert.deepEqual(expected, ["replaced-by-another-publisher"]);
    assert.equal(decision.status, "proposed", JSON.stringify(decision.gaps));
    assert.equal(pinnedRelease, "rebuilt-release");
  });
});

test("a channel that changes after the read still refuses the upload", () => {
  inTemp("baseline-moved", (root) => {
    const { decision, expected } = proposeAgainst({
      root,
      active: "published-after-the-read",
      readActive: () => ({ [DATASET]: "replaced-by-another-publisher" }),
    });
    assert.deepEqual(expected, ["replaced-by-another-publisher"]);
    assert.equal(decision.status, "gap");
  });
});

test("an unreadable channel leaves the step comparing with the pin", () => {
  inTemp("baseline-unreadable", (root) => {
    const { expected } = proposeAgainst({ root, active: "pinned-release", readActive: () => null });
    assert.deepEqual(expected, ["pinned-release"]);
  });
});

test("the channel is not read when nothing is uploaded", () => {
  inTemp("baseline-quiet", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const same = JSON.stringify({ generated_at: "2026-12-13T00:00:00.000Z" });
    for (const dir of [join(source, "site/data"), join(work, "ops/first-class-refresh")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(source, LOOKUP), same);
    writeFileSync(join(work, PIN), `${JSON.stringify({
      datasets: [{ dataset_id: DATASET, release_id: "pinned-release", files: [{ path: LOOKUP, sha256: sha256Hex(same), bytes: Buffer.byteLength(same) }] }],
    }, null, 2)}\n`);
    const decision = runRetainedPinPropose({
      sourceRoot: source,
      worktree: work,
      datasets: [{ artifact_id: DATASET, dataset_id: DATASET, pin: PIN, path: LOOKUP }],
      companions: [],
      vintages: { [DATASET]: "2026-12-13T00:00:00.000Z" },
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn: replacingTheActiveRelease({
        spawn: () => assert.fail("nothing to upload"),
        datasetIds: [DATASET],
        readActive: () => assert.fail("nothing to upload, so nothing to read"),
      }),
    });
    assert.equal(decision.status, "unchanged");
  });
});

test("each installed command that publishes against a pin reads the channel first", () => {
  for (const tool of ["tools/refresh_retained_pin_generations.mjs", "tools/refresh_linked_land_generation.mjs"]) {
    const text = readFileSync(join(ROOT, tool), "utf8");
    const entry = text.slice(text.indexOf("const isMain"));
    assert.match(entry, /spawn: replacingTheActiveRelease\(\{\s+spawn: defaultSpawn,/, tool);
  }
});

test("a rollback and any call that uploads nothing pass through unread and unchanged", () => {
  const seen = [];
  const spawn = replacingTheActiveRelease({
    spawn(_executable, args) {
      seen.push(args);
      return { status: 0 };
    },
    datasetIds: [DATASET],
    readActive: () => assert.fail("no upload, so nothing to read"),
  });
  const rollback = ["tools/publish_data_release.mjs", "--r2-api-bucket", "b", "--rollback", DATASET, "--to-release", "prior"];
  const check = ["tools/verify_something.mjs", "--check"];
  spawn(process.execPath, rollback, { cwd: "/nowhere", env: {} });
  spawn(process.execPath, check, { cwd: "/nowhere", env: {} });
  assert.deepEqual(seen, [rollback, check]);
});

test("a first publication expects nothing, and an upload keeps every other argument in place", () => {
  const seen = [];
  const spawn = replacingTheActiveRelease({
    spawn(_executable, args) {
      seen.push(args);
      return { status: 0 };
    },
    datasetIds: ["new", "old"],
    readActive: () => ({ new: null, old: "active-old" }),
  });
  const upload = (id, extra) => ["tools/publish_data_release.mjs", "--r2-api-bucket", "b", "--dataset", id, "--path", "p", ...extra, "--receipt-out", "r"];
  spawn(process.execPath, upload("new", ["--expected-previous-release", "pinned-new"]), { cwd: "/nowhere", env: {} });
  spawn(process.execPath, upload("old", []), { cwd: "/nowhere", env: {} });
  assert.deepEqual(seen[0], upload("new", []));
  assert.deepEqual(seen[1], [...upload("old", []), "--expected-previous-release", "active-old"]);
});
