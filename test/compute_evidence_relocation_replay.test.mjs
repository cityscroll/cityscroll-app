// Pinned replay for the relocation of the compute-policy measurement receipts out of
// docs/evidence. The "before" side is frozen by content hash in the receipt fixture (the
// bytes of each receipt at the recorded base revision); the "after" side is the working
// tree. Run both sides offline with:
//
//   node --test test/compute_evidence_relocation_replay.test.mjs
//
// A receipt that is re-measured later changes its registry digest; that input is then
// superseded and only the registry-to-file binding is checked for it.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECEIPT_PATH = "test/fixtures/compute-evidence-relocation/replay-receipt.json";
const REGISTRY_PATH = "architecture/compute-policy-exceptions.json";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

function registryEntries(value, found = []) {
  if (Array.isArray(value)) value.forEach((item) => registryEntries(item, found));
  else if (value && typeof value === "object") {
    if (typeof value.evidence_path === "string") found.push(value);
    Object.values(value).forEach((item) => registryEntries(item, found));
  }
  return found;
}

export function replayComputeEvidenceRelocation() {
  const started = performance.now();
  const receipt = readJson(RECEIPT_PATH);
  const entries = registryEntries(readJson(REGISTRY_PATH));
  const differences = [];
  let filesCompared = 0;
  let entriesCompared = 0;
  let superseded = 0;
  for (const input of receipt.inputs.relocated) {
    const bound = entries.filter((entry) => entry.evidence_path === input.after_path);
    if (!bound.length) {
      differences.push({ path: input.after_path, kind: "no_registry_entry" });
      continue;
    }
    if (!existsSync(join(ROOT, input.after_path))) {
      differences.push({ path: input.after_path, kind: "missing_after_file" });
      continue;
    }
    const bytes = readFileSync(join(ROOT, input.after_path));
    const digest = sha256(bytes);
    for (const entry of bound) {
      if (entry.evidence_digest !== digest) differences.push({ path: input.after_path, kind: "registry_digest_unbound" });
    }
    if (bound.every((entry) => entry.evidence_digest !== input.sha256)) {
      superseded += 1;
      continue;
    }
    filesCompared += 1;
    entriesCompared += bound.length;
    if (digest !== input.sha256) differences.push({ path: input.after_path, kind: "bytes_differ", before: input.sha256, after: digest });
    if (bytes.length !== input.bytes) differences.push({ path: input.after_path, kind: "size_differs", before: input.bytes, after: bytes.length });
    if (existsSync(join(ROOT, input.before_path))) differences.push({ path: input.before_path, kind: "before_path_still_present" });
  }
  for (const entry of entries) {
    if (entry.evidence_path.startsWith("docs/evidence/")) {
      differences.push({ path: entry.evidence_path, kind: "registry_points_into_docs_evidence" });
    }
  }
  for (const input of receipt.inputs.retired) {
    if (existsSync(join(ROOT, input.path))) differences.push({ path: input.path, kind: "retired_file_present" });
  }
  return {
    receipt,
    files_compared: filesCompared,
    registry_entries_compared: entriesCompared,
    superseded,
    differences,
    run_time_ms: Math.round((performance.now() - started) * 10) / 10,
  };
}

test("relocated compute receipts are byte-identical to the frozen inputs and every registry entry binds to them", () => {
  const replay = replayComputeEvidenceRelocation();
  assert.deepEqual(replay.differences, []);
  assert.equal(replay.files_compared + replay.superseded, replay.receipt.inputs.relocated.length);
});

test("the replay receipt states its inputs, command, counts, differences, run time, verdict, and limits", () => {
  const receipt = readJson(RECEIPT_PATH);
  assert.equal(receipt.schema, "cityscroll.pinned_replay_receipt.v1");
  assert.match(receipt.base_revision, /^[a-f0-9]{40}$/);
  assert.equal(receipt.command, "node --test test/compute_evidence_relocation_replay.test.mjs");
  for (const input of [...receipt.inputs.relocated, ...receipt.inputs.retired, receipt.inputs.registry_before]) {
    assert.match(input.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(input.bytes) && input.bytes > 0);
  }
  assert.equal(receipt.compared.files, receipt.inputs.relocated.length);
  assert.equal(
    receipt.compared.registry_entries,
    receipt.inputs.relocated.reduce((sum, input) => sum + input.registry_entries, 0),
  );
  assert.ok(Array.isArray(receipt.differences.examples));
  assert.ok(receipt.run_time_ms > 0);
  assert.equal(receipt.verdict, "identical");
  assert.ok(receipt.does_not_establish.length > 0);
});
