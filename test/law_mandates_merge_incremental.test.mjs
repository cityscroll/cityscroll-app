import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { mergeMandatePayloads } from "../tools/law_mandates/merge_incremental.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

const SCRIPT = fileURLToPath(new URL("../tools/law_mandates/merge_incremental.mjs", import.meta.url));

function mandate(matterId, sequence, extra = {}) {
  return {
    mandate_id: `${matterId}-${String(sequence).padStart(3, "0")}`,
    matter_id: matterId,
    agency: "Department of Parks and Recreation",
    duty_text: `Duty ${matterId}-${sequence}`,
    quote_verified: true,
    status: "verified",
    ...extra,
  };
}

function law(matterId, mandates) {
  return { matter_id: matterId, enactment_date: "2026-10-10", mandates, quote_receipts: [] };
}

function payload(generatedAt, laws, extras = {}) {
  const mandates = laws.flatMap((entry) => entry.mandates);
  const quote_receipts = mandates.map((row) => ({ mandate_id: row.mandate_id, matter_id: row.matter_id, quote_verified: row.quote_verified }));
  return {
    schema_version: "cityscroll-mandates-backfill-v1",
    generated_at: generatedAt,
    model: "model-a",
    prompt_version: "prompt-v2",
    laws,
    mandates,
    quote_receipts,
    receipt: {
      law_count: laws.length,
      mandate_count: mandates.length,
      verified_count: mandates.filter((row) => row.quote_verified).length,
      candidate_count: 0,
      quote_receipt_count: quote_receipts.length,
    },
    ...extras,
  };
}

const BASE = () => payload("2026-10-06T13:48:38.716Z", [law("100", [mandate("100", 1), mandate("100", 2)]), law("101", [])], {
  receipt_note: "kept",
});
const INCREMENT = () => payload("2026-12-05T09:00:00.000Z", [
  law("200", [mandate("200", 1), mandate("200", 2, { quote_verified: false, status: "candidate" })]),
  law("201", []),
]);

test("merge adds only new laws, mandates and receipts, without duplicates", () => {
  const merged = mergeMandatePayloads(BASE(), INCREMENT());
  assert.deepEqual(merged.added_matter_ids, ["200", "201"]);
  assert.equal(merged.added_mandate_count, 2);
  const ids = merged.payload.mandates.map((row) => row.mandate_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, ["100-001", "100-002", "200-001", "200-002"]);
  assert.equal(new Set(merged.payload.laws.map((entry) => entry.matter_id)).size, 4);
  assert.equal(merged.payload.quote_receipts.length, 4);
  assert.equal(merged.payload.receipt.law_count, 4);
  assert.equal(merged.payload.receipt.mandate_count, 4);
  assert.equal(merged.payload.receipt.verified_count, 3);
  assert.equal(merged.payload.receipt.candidate_count, 1);
  assert.equal(merged.payload.receipt.quote_receipt_count, 4);
});

test("merge leaves every existing law, mandate and receipt exactly as it was", () => {
  const base = BASE();
  const before = JSON.stringify(base);
  const merged = mergeMandatePayloads(base, INCREMENT());
  assert.equal(JSON.stringify(base), before, "the base object is not mutated");
  assert.equal(JSON.stringify(merged.payload.laws.slice(0, 2)), JSON.stringify(BASE().laws));
  assert.equal(JSON.stringify(merged.payload.mandates.slice(0, 2)), JSON.stringify(BASE().mandates));
  assert.equal(JSON.stringify(merged.payload.quote_receipts.slice(0, 2)), JSON.stringify(BASE().quote_receipts));
  assert.equal(merged.payload.receipt_note, "kept");
});

test("an increment that re-extracts a retained law never overwrites it", () => {
  const increment = payload("2026-12-05T09:00:00.000Z", [
    law("100", [mandate("100", 1, { duty_text: "rewritten" }), mandate("100", 9)]),
    law("300", [mandate("300", 1)]),
  ]);
  const merged = mergeMandatePayloads(BASE(), increment);
  assert.deepEqual(merged.added_matter_ids, ["300"]);
  assert.deepEqual(merged.skipped_existing_matter_ids, ["100"]);
  assert.equal(merged.payload.mandates.find((row) => row.mandate_id === "100-001").duty_text, "Duty 100-1");
  assert.equal(merged.payload.mandates.some((row) => row.mandate_id === "100-009"), false);
  assert.equal(merged.payload.laws.filter((entry) => entry.matter_id === "100").length, 1);
});

test("merged generated_at is the new extraction's time and the run is recorded", () => {
  const merged = mergeMandatePayloads(BASE(), INCREMENT());
  assert.equal(merged.payload.generated_at, "2026-12-05T09:00:00.000Z");
  assert.deepEqual(merged.payload.incremental_extractions, [{
    generated_at: "2026-12-05T09:00:00.000Z",
    model: "model-a",
    prompt_version: "prompt-v2",
    law_count: 2,
    mandate_count: 2,
  }]);
});

test("an increment that adds nothing keeps the retained time instead of restamping", () => {
  const merged = mergeMandatePayloads(BASE(), payload("2026-12-05T09:00:00.000Z", [law("100", [mandate("100", 1)])]));
  assert.equal(merged.payload.generated_at, "2026-10-06T13:48:38.716Z");
  assert.equal(merged.payload.incremental_extractions, undefined);
  assert.equal(merged.payload.laws.length, 2);
});

test("merge refuses payloads it cannot honestly combine", () => {
  assert.throws(() => mergeMandatePayloads(BASE(), { ...INCREMENT(), generated_at: undefined }), /merge_increment_generated_at_missing/);
  assert.throws(() => mergeMandatePayloads(BASE(), { ...INCREMENT(), generated_at: "2026-09-01T00:00:00.000Z" }), /merge_increment_older_than_base/);
  assert.throws(() => mergeMandatePayloads(BASE(), { ...INCREMENT(), schema_version: "other" }), /merge_schema_mismatch/);
  assert.throws(() => mergeMandatePayloads({ laws: [] }, INCREMENT()), /merge_base_payload_invalid/);
});

test("the command line merges two payload files into the output path", () => {
  withTempDirSync("merge-incremental-", (dir) => {
    const base = join(dir, "base.json");
    const increment = join(dir, "increment.json");
    const out = join(dir, "out.json");
    writeFileSync(base, JSON.stringify(BASE()));
    writeFileSync(increment, JSON.stringify(INCREMENT()));
    const run = spawnSync(process.execPath, [SCRIPT, "--base", base, "--increment", increment, "--out", out], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /merged laws=2 mandates=2 already_present=0 generated_at=2026-12-05T09:00:00.000Z/);
    const merged = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(merged.laws.length, 4);
    assert.equal(merged.generated_at, "2026-12-05T09:00:00.000Z");
  });
});
