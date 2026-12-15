import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("preflight exempts only an absent parcel directory explicitly retired from Git", t => {
  const root = mkdtempSync(join(tmpdir(), "preflight-geography-"));
  const helper = fileURLToPath(new URL("../tools/verify_local_parcel_snapshot.sh", import.meta.url));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  function check(name, { datasets, local = false, fail = "" }, shouldPass, expectedInvocations) {
    const cwd = join(root, name);
    const log = join(cwd, "invocations.log");
    mkdirSync(join(cwd, "ops/first-class-refresh"), { recursive: true });
    mkdirSync(join(cwd, "tools"), { recursive: true });
    if (datasets !== undefined) {
      writeFileSync(join(cwd, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify({ datasets }));
    }
    if (local) mkdirSync(join(cwd, "site/data/parcel-geography"), { recursive: true });
    function stub(label, exitCode) {
      return [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(process.env.INVOCATION_LOG, "${label} " + process.argv.slice(2).join(" ") + "\\n");`,
        `if (process.env.FAIL_BUILDER === "${label}") process.exit(${exitCode});`
      ].join("\n");
    }
    writeFileSync(join(cwd, "tools/build_citywide_parcel_points.mjs"), stub("points", 23));
    writeFileSync(join(cwd, "tools/build_parcel_memberships.mjs"), stub("memberships", 29));
    const run = spawnSync("bash", [helper], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, INVOCATION_LOG: log, FAIL_BUILDER: fail }
    });
    assert.equal(run.status === 0, shouldPass, run.stderr);
    const invocations = readFileSync(log, { encoding: "utf8", flag: "a+" }).trim().split("\n").filter(Boolean);
    assert.deepEqual(invocations, expectedInvocations);
  }

  const retired = [{ dataset_id: "parcel-geography", git_commit: false }];
  const checks = ["points --check", "memberships --check"];
  check("retired-absent", { datasets: retired }, true, []);
  check("local-partial", { datasets: retired, local: true }, true, checks);
  check("missing-registry", {}, false, []);
  check("missing-entry", { datasets: [{ dataset_id: "address-index", git_commit: false }] }, false, []);
  check("duplicate-entry", { datasets: [...retired, ...retired] }, false, []);
  check("unknown-metadata", { datasets: [{ dataset_id: "parcel-geography" }] }, false, []);
  check("not-retired", { datasets: [{ dataset_id: "parcel-geography", git_commit: true }] }, false, []);
  check("points-fail", { datasets: retired, local: true, fail: "points" }, false, [checks[0]]);
  check("memberships-fail", { datasets: retired, local: true, fail: "memberships" }, false, checks);
});
