import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { publicationBaselineBytes } from "../ops/first-class-refresh/guard-publication.mjs";

test("a hydrated meetings snapshot is the publication baseline", () => {
  const root = mkdtempSync(join(tmpdir(), "meetings-baseline-"));
  const relative = "site/data/community_board_meeting_index.json";
  const snapshot = join(root, ".artifacts/meetings-release-baseline", relative);
  mkdirSync(join(snapshot, ".."), { recursive: true });
  writeFileSync(snapshot, '{"rows":[1]}\n');
  try {
    assert.equal(publicationBaselineBytes(relative, { root }).toString(), '{"rows":[1]}\n');
    assert.equal(publicationBaselineBytes("site/data/rules_domain_observations.json", { root, baselineRef: "does-not-exist" }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
