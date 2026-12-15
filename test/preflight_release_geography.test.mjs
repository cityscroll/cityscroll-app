import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("preflight exempts only an absent parcel directory explicitly retired from Git", t => {
  const cwd = mkdtempSync(join(tmpdir(), "preflight-geography-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = readFileSync(new URL("../tools/preflight-required-checks.sh", import.meta.url), "utf8");
  const fn = source.match(/^preflight_parcel_checks\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(fn);
  const registry = "ops/first-class-refresh/r2-data-plane-datasets.json";
  mkdirSync(join(cwd, "ops/first-class-refresh"), { recursive: true });
  const commands = [
    "node tools/build_citywide_parcel_points.mjs --check",
    "node tools/build_parcel_memberships.mjs --check"
  ];
  function check(datasets, expected) {
    writeFileSync(join(cwd, registry), JSON.stringify({ datasets }));
    const run = spawnSync("bash", ["-ec", fn + '\nrun_and_fail() { echo "$*"; }\npreflight_parcel_checks'], { cwd, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.split("\n").filter(line => line.startsWith("node ")), expected);
  }
  const retired = [{ dataset_id: "parcel-geography", git_commit: false }];
  check(retired, []);
  check([{ dataset_id: "address-index", git_commit: false }], commands);
  check([{ dataset_id: "parcel-geography", git_commit: true }], commands);
  mkdirSync(join(cwd, "site/data/parcel-geography"), { recursive: true });
  check(retired, commands);
});
