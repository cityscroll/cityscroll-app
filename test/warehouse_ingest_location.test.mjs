import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { REPO_ROOT, WAREHOUSE_DIR, warehouseScriptEnv, warehouseScriptPath } from "../warehouse/lib/catalog.mjs";

test("the warehouse ingest script comes from CITYSCROLL_WAREHOUSE_SCRIPTS_DIR when the host names it", () => {
  assert.equal(
    warehouseScriptPath("ingest.py", { CITYSCROLL_WAREHOUSE_SCRIPTS_DIR: "/srv/acquisition/warehouse/scripts" }),
    "/srv/acquisition/warehouse/scripts/ingest.py",
  );
  assert.equal(warehouseScriptPath("ingest.py", {}), join(WAREHOUSE_DIR, "scripts", "ingest.py"));
  assert.equal(warehouseScriptPath("ingest.py", { CITYSCROLL_WAREHOUSE_SCRIPTS_DIR: "  " }), join(WAREHOUSE_DIR, "scripts", "ingest.py"));
});

test("the ingest script is told this checkout's warehouse directory", () => {
  const env = warehouseScriptEnv({ PATH: "/usr/bin", CITYSCROLL_WAREHOUSE_DIR: "/elsewhere" });
  assert.equal(env.CITYSCROLL_WAREHOUSE_DIR, WAREHOUSE_DIR);
  assert.equal(env.PATH, "/usr/bin");
});

test("every builder that runs the ingest script resolves it through the catalog seam", () => {
  for (const tool of [
    "tools/build_ocp_warehouse_lookup.mjs",
    "tools/build_zap_warehouse_lookup.mjs",
    "tools/build_zap_bbl_warehouse_lookup.mjs",
    "tools/build_doing_business_warehouse_lookup.mjs",
    "tools/check_zap_bulk_freshness.mjs",
  ]) {
    const source = readFileSync(join(REPO_ROOT, tool), "utf8");
    assert.doesNotMatch(source, /WAREHOUSE_DIR,\s*"scripts",\s*"ingest\.py"/, `${tool} builds the in-tree ingest path itself`);
    const spawns = source.match(/warehouseScriptPath\("ingest\.py"\)/g) || [];
    const envs = source.match(/env: warehouseScriptEnv\(\)/g) || [];
    assert.ok(spawns.length > 0, `${tool} does not use warehouseScriptPath`);
    assert.equal(envs.length, spawns.length, `${tool} must pass warehouseScriptEnv() to each ingest spawn`);
  }
});
