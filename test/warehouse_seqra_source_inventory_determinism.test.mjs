import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "tools", "build_seqra_source_inventory.mjs");

function run(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
}

describe("SEQRA source inventory CLI determinism", () => {
  it("running the builder twice from the same observation produces byte-identical receipts and --check passes", () => {
    const dir = mkdtempSync(join(tmpdir(), "seqra-inventory-det-"));
    const outFile = join(dir, "seqra_source_inventory_latest.json");
    try {
      const first = run("--out", outFile);
      assert.equal(first.status, 0, first.stderr);
      const firstBytes = readFileSync(outFile, "utf8");

      const second = run("--out", outFile);
      assert.equal(second.status, 0, second.stderr);
      const secondBytes = readFileSync(outFile, "utf8");

      assert.equal(firstBytes, secondBytes);

      const checked = run("--check", "--out", outFile);
      assert.equal(checked.status, 0, checked.stderr);
      assert.match(checked.stdout, /SEQRA source inventory receipt OK/);

      const receipt = JSON.parse(secondBytes);
      assert.equal(receipt.schema, "cityscroll.seqra_source_inventory_receipt.v1");
      assert.equal(receipt.out_of_scope_record_count, 3);
      assert.equal(receipt.scope_classification.california_or_ceqa_admitted_count, 0);
      assert.equal(receipt.temporal_leakage_count, 0);
      assert.equal(receipt.gate.resident_ingestion_committed, false);
      assert.equal(receipt.gate.public_predictive_claim_authorized, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unrecognized flag rather than silently ignoring it", () => {
    const result = run("--bogus");
    assert.notEqual(result.status, 0);
  });

  it("refuses --refresh and --check together", () => {
    const result = run("--refresh", "--check");
    assert.notEqual(result.status, 0);
  });
});
