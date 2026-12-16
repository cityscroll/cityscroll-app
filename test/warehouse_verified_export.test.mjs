/**
 * Verified complete export for the awards warehouse snapshot.
 *
 * The publisher's legacy rows.csv export answers HTTP 410. The acceptance,
 * refusal and keep-last-good cases live in the Python suite beside this file
 * and run against a loopback fake publisher built from synthetic rows.
 *
 *   node --test test/warehouse_verified_export.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getDataset } from "../warehouse/lib/catalog.mjs";
import { OCP_BULK_INGEST_ARGS } from "../warehouse/lib/ocp_catalog_freshness.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the awards dataset declares a bounded, keyed, verified export", () => {
  const ocp = getDataset("ocp-recent-contract-awards");
  assert.equal(ocp.wh02_full_export, true);
  assert.equal(ocp.bulk_export.strategy, "soda_verified_pages");
  assert.equal(ocp.bulk_export.key, "request_id");
  assert.equal(ocp.bulk_export.vintage_field, "start_date");
  assert.ok(ocp.required_fields.includes(ocp.bulk_export.key));
  assert.ok(ocp.required_fields.includes(ocp.bulk_export.vintage_field));
  for (const bound of ["page_size", "min_row_count", "max_rows", "max_bytes", "total_timeout_s"]) {
    assert.ok(Number.isInteger(ocp.bulk_export[bound]) && ocp.bulk_export[bound] > 0, bound);
  }
  assert.ok(ocp.bulk_export.min_row_count < ocp.bulk_export.max_rows);
});

test("the lookup builder still asks for a consented bulk ingest and fails closed", () => {
  assert.deepEqual([...OCP_BULK_INGEST_ARGS], [
    "--dataset",
    "ocp-recent-contract-awards",
    "--bulk",
    "--ack-large",
  ]);
  const builder = readFileSync(join(ROOT, "tools", "build_ocp_warehouse_lookup.mjs"), "utf8");
  assert.match(builder, /if \(result\.status !== 0\) \{[\s\S]{0,200}throw new Error\(`OCP bulk ingest failed/);
});

test("acceptance, refusal and keep-last-good cases pass against a fake publisher", () => {
  const run = spawnSync(
    "python3",
    ["-m", "unittest", "discover", "-s", "test", "-p", "warehouse_verified_export_test.py"],
    { cwd: ROOT, encoding: "utf8" },
  );
  const output = `${run.stdout || ""}\n${run.stderr || ""}`;
  assert.equal(run.status, 0, output.slice(-4000));
  const ran = /Ran (\d+) tests/.exec(output);
  assert.ok(ran && Number(ran[1]) >= 27, output.slice(-2000));
});
