import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { derivedReleaseOutputs } from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import { resealAdvancedReleasePins, verifyReleasePins, withPublicationCheckpoint } from "../tools/lib/refresh_publication.mjs";

function sha(text) {
  return createHash("sha256").update(text).digest("hex");
}

test("a successful rebuild keeps declared release outputs and restores other pins", () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-checkpoint-"));
  try {
    mkdirSync(join(root, "site/data"), { recursive: true });
    const lookup = "site/data/agency_constellation_lookup.json";
    const source = "site/data/entity_intelligence_lookup.json";
    writeFileSync(join(root, lookup), "{\"agency_count\":1}\n");
    writeFileSync(join(root, source), "{\"rows\":1}\n");
    const pins = new Map([
      [lookup, sha("{\"agency_count\":1}\n")],
      [source, sha("{\"rows\":1}\n")],
    ]);
    withPublicationCheckpoint(root, ["site"], (checkpoint) => {
      writeFileSync(join(root, lookup), "{\"agency_count\":2}\n");
      writeFileSync(join(root, source), "{\"rows\":2}\n");
      checkpoint({ status: 0 });
    }, pins, [lookup]);
    assert.equal(readFileSync(join(root, lookup), "utf8"), "{\"agency_count\":2}\n");
    assert.equal(readFileSync(join(root, source), "utf8"), "{\"rows\":1}\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("derived release outputs include the lookups the refresh rebuilds", () => {
  const outputs = derivedReleaseOutputs();
  for (const path of [
    "site/data/agency_constellation_lookup.json",
    "site/data/process_conformance_lookup.json",
    "site/data/community_board_activity_lookup.json",
    "site/data/district_activity.json",
    "site/data/shared_meeting_read_model.json",
    "site/data/shared_meeting_read_model",
  ]) {
    assert.ok(outputs.includes(path), path);
  }
});

test("a rebuilt meeting catalog keeps its shard directory with the index", () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-checkpoint-meetings-"));
  try {
    const index = "site/data/shared_meeting_read_model.json";
    const shard = "site/data/shared_meeting_read_model/shard-000.json";
    const pinned = "site/data/district_boundaries.json";
    mkdirSync(join(root, "site/data/shared_meeting_read_model"), { recursive: true });
    writeFileSync(join(root, index), "{\"rows\":1}\n");
    writeFileSync(join(root, shard), "{\"rows\":[]}\n");
    writeFileSync(join(root, pinned), "{\"v\":1}\n");
    const pins = new Map([
      [index, sha("{\"rows\":1}\n")],
      [shard, sha("{\"rows\":[]}\n")],
      [pinned, sha("{\"v\":1}\n")],
    ]);
    withPublicationCheckpoint(root, ["site"], (checkpoint) => {
      writeFileSync(join(root, index), "{\"rows\":2}\n");
      writeFileSync(join(root, shard), "{\"rows\":[\"meeting:bsa_calendar:bsa-2026-12-14\"]}\n");
      writeFileSync(join(root, pinned), "{\"v\":2}\n");
      checkpoint({ status: 0 });
    }, pins, [index, "site/data/shared_meeting_read_model"]);
    assert.equal(readFileSync(join(root, index), "utf8"), "{\"rows\":2}\n");
    assert.match(readFileSync(join(root, shard), "utf8"), /bsa-2026-12-14/);
    assert.equal(readFileSync(join(root, pinned), "utf8"), "{\"v\":1}\n");
    assert.throws(() => verifyReleasePins(root, pins), /missing or mismatched pinned release input: site\/data\/shared_meeting_read_model\.json/);
    const advanceable = [index, "site/data/shared_meeting_read_model"];
    assert.deepEqual(resealAdvancedReleasePins(root, pins, advanceable), [index, shard]);
    verifyReleasePins(root, pins);
    assert.equal(pins.get(pinned), sha("{\"v\":1}\n"));
    writeFileSync(join(root, pinned), "{\"v\":2}\n");
    assert.deepEqual(resealAdvancedReleasePins(root, pins, advanceable), []);
    assert.equal(pins.get(pinned), sha("{\"v\":1}\n"));
    assert.throws(() => verifyReleasePins(root, pins), /district_boundaries/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reseal names every advanced pin across the bounded hash window", () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-checkpoint-window-"));
  try {
    mkdirSync(join(root, "site/data"), { recursive: true });
    const pins = new Map();
    const expected = [];
    for (let index = 0; index < 17; index += 1) {
      const name = `site/data/release_output_${String(index).padStart(2, "0")}.json`;
      writeFileSync(join(root, name), `{"v":1,"i":${index}}\n`);
      pins.set(name, sha(`{"v":0,"i":${index}}\n`));
      expected.push(name);
    }
    const held = "site/data/release_output_held.json";
    writeFileSync(join(root, held), "{\"v\":1}\n");
    pins.set(held, sha("{\"v\":0}\n"));
    assert.deepEqual(resealAdvancedReleasePins(root, pins, expected), expected);
    for (const name of expected) assert.equal(pins.get(name), sha(readFileSync(join(root, name), "utf8")));
    assert.equal(pins.get(held), sha("{\"v\":0}\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
