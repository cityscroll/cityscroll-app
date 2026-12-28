import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("record-relevance production read-back checker CLI is available", () => {
  const help = spawnSync(
    "python3",
    ["tools/capture_near_you_record_relevance_production_read.py", "--help"],
    { cwd: new URL("..", import.meta.url), encoding: "utf8" },
  );
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--check/);
});

test("record-relevance capture tool rejects alternate CLI targets", () => {
  for (const option of ["--site", "--output"]) {
    const result = spawnSync(
      "python3",
      ["tools/capture_near_you_record_relevance_production_read.py", option, "alternate"],
      { cwd: new URL("..", import.meta.url), encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unrecognized arguments/);
  }
});
