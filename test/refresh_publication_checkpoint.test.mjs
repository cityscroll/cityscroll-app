import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { derivedReleaseOutputs } from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import { withPublicationCheckpoint } from "../tools/lib/refresh_publication.mjs";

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
  ]) {
    assert.ok(outputs.includes(path), path);
  }
});
