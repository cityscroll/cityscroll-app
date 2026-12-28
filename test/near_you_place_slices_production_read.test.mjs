import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("place-slices capture tool rejects alternate CLI targets", () => {
  for (const option of ["--site", "--output"]) {
    const result = spawnSync(
      "python3",
      ["tools/capture_near_you_place_slices_production_read.py", option, "alternate"],
      { cwd: new URL("..", import.meta.url), encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unrecognized arguments/);
  }
});

// The discovery-recovery scenario of the default-local-home capture tool reads
// the same served surfaces; like this read-back it owns its evidence paths and
// accepts no alternate output or site target.
test("discovery-recovery capture scenario rejects alternate CLI targets", () => {
  for (const option of ["--site", "--output", "--manifest"]) {
    const script = `
import sys
sys.path.insert(0, "tools")
import deployed_capture_ancestor as dca
dca.load_recorded_delivery = lambda _p: "a" * 40
import capture_default_local_home_journey as cap
sys.argv = ["capture_default_local_home_journey.py", "--scenario", "discovery-recovery", ${JSON.stringify(option)}, "alternate"]
cap.main()
`;
    const result = spawnSync(
      "python3",
      ["-c", script],
      { cwd: new URL("..", import.meta.url), encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unrecognized arguments/);
  }
});
