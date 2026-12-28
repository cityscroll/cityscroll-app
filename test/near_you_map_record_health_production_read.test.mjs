import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function syntheticReceipt() {
  return {
    deployment: {
      revision: "a".repeat(40),
    },
    evidence_class: "deployed-production-read-back",
    letters: {
      A3: {
        clause: "retry_succeeds_after_recoverable_read_failure",
        reads: [
          {
            name: "production-retry-recovery-desktop",
            served_values: {
              action: { retry_pressed: true },
              after: {
                deferred_state: "ready",
                heading: "Greenpoint",
                results_heading: "Meetings in Greenpoint",
              },
              before: {
                deferred_state: "error",
                heading: "Greenpoint",
                retry_present: true,
              },
              neighborhood_context_intact: true,
              retry_preserved: {
                geo: "nta2020:BK0101",
                lens: "meetings",
              },
            },
          },
        ],
      },
    },
    producer: {
      letters: ["A3"],
      path: "docs/evidence/near-you-map-record-health/read-back.json",
    },
    public_alias: "c42128caee453",
    schema: "cityscroll.near_you_map_record_health_production_read.v1",
  };
}

test("map-record-health validator accepts valid A3 recovery receipt and rejects mutated receipts", () => {
  const receipt = syntheticReceipt();
  const script = `
import copy, json, sys
sys.path.insert(0, "tools")
import capture_near_you_map_record_health_retry_recovery_production_read as cap

receipt = json.loads(${JSON.stringify(JSON.stringify(receipt))})
cap.validate(receipt)

bad_verdict = copy.deepcopy(receipt)
bad_verdict["letters"]["A3"]["reads"][0]["served_values"]["after"]["result"] = "pass"
try:
    cap.validate(bad_verdict)
except AssertionError as err:
    assert "pass verdict" in str(err), err
else:
    raise AssertionError("verdict field was accepted")

bad_heading = copy.deepcopy(receipt)
bad_heading["letters"]["A3"]["reads"][0]["served_values"]["after"]["heading"] = "Other"
try:
    cap.validate(bad_heading)
except AssertionError as err:
    assert "heading must stay intact" in str(err), err
else:
    raise AssertionError("changed heading was accepted")

print("ok")
`;
  const result = spawnSync("python3", ["-c", script], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ok/);
});

test("map-record-health canonical JSON checker accepts sorted JSON and rejects unsorted JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "map-record-health-"));
  try {
    const good = join(dir, "good.json");
    const bad = join(dir, "bad.json");
    writeFileSync(good, '{\n  "a": 1,\n  "b": 2\n}\n', "utf8");
    writeFileSync(bad, '{\n  "b": 2,\n  "a": 1\n}\n', "utf8");
    const script = `
from pathlib import Path
import sys
sys.path.insert(0, "tools")
import capture_near_you_map_record_health_retry_recovery_production_read as cap

cap.ROOT = Path(${JSON.stringify(dir)})
cap.assert_canonical_json(Path(${JSON.stringify(good)}))
try:
    cap.assert_canonical_json(Path(${JSON.stringify(bad)}))
except AssertionError:
    print("rejected_unsorted")
else:
    raise AssertionError("unsorted JSON was accepted")
`;
    const result = spawnSync("python3", ["-c", script], { cwd: ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /rejected_unsorted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
