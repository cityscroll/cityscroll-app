import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { districtActivityBuiltAt } from "../tools/lib/district_activity.mjs";
import {
  DEFER_GATED_PIN_INPUTS,
  deferredGatedInputFinding,
  GATED_OUTPUT_PIN_OWNER,
  GATED_PIN_INPUTS,
  GATED_PIN_OUTPUTS,
  pinRowHeldByRelease,
  restoreDeferredGatedInputs,
} from "../tools/lib/gated_release_outputs.mjs";
import { checkGatedOutputPins, proposeGatedOutputPins } from "../tools/refresh_gated_output_pins.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function pinDocument(output, releaseId, sha, bytes) {
  return {
    schema: "test",
    datasets: [{
      dataset_id: output.dataset_id,
      release_id: releaseId,
      files: [{ path: output.path, sha256: sha, bytes }],
    }],
  };
}

test("every gated pinned output names the publisher that advances its pin", () => {
  const registry = JSON.parse(readFileSync(path.join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const runner = readFileSync(path.join(ROOT, "ops/first-class-refresh/run-warehouse-refresh.sh"), "utf8");
  const publisher = readFileSync(path.join(ROOT, GATED_OUTPUT_PIN_OWNER), "utf8");
  const workflow = readFileSync(path.join(ROOT, ".github/workflows/first-class-refresh.yml"), "utf8");
  const refresh = readFileSync(path.join(ROOT, "tools/first_class_refresh.mjs"), "utf8");
  const publishAt = runner.lastIndexOf("node tools/publish_data_release.mjs");
  const proposeAt = runner.indexOf("tools/refresh_gated_output_pins.mjs --propose");
  const checkAt = runner.indexOf("tools/refresh_gated_output_pins.mjs --check");
  const commitAt = runner.indexOf("git commit --quiet");
  assert.ok(publishAt > 0 && proposeAt > publishAt && checkAt > proposeAt && commitAt > checkAt);
  assert.match(publisher, /manifest_files/);
  assert.match(publisher, /show-release/);
  assert.match(workflow, new RegExp(`${DEFER_GATED_PIN_INPUTS}: "1"`));
  assert.match(refresh, /restoreDeferredGatedInputs/);
  assert.match(runner, /lookup-tail-release-pin\.json/);
  assert.match(runner, /org-entity-geo-release-pin\.json/);
  for (const output of GATED_PIN_OUTPUTS) {
    const dataset = registry.datasets.find((entry) => entry.dataset_id === output.dataset_id);
    assert.equal(dataset?.git_commit, false, output.dataset_id);
    assert.ok(dataset.paths.includes(output.path), output.dataset_id);
    const base = path.basename(output.path);
    for (const gate of output.freshness_gates) {
      const source = readFileSync(path.join(ROOT, gate), "utf8");
      assert.match(source, new RegExp(base.replace(".", "\\.")));
    }
  }
  for (const input of GATED_PIN_INPUTS) {
    assert.ok(input.feeds.every((id) => GATED_PIN_OUTPUTS.some((output) => output.dataset_id === id)));
    assert.match(deferredGatedInputFinding(input.artifact_id), /^withheld /);
  }
});

test("a pin row is held only when the release manifest names the same bytes", () => {
  const output = GATED_PIN_OUTPUTS[0];
  const sha = "a".repeat(64);
  const manifest = {
    dataset_id: output.dataset_id,
    release_id: "20260101T000000Z-abcdefabcdef",
    files: [{ served_path: output.path.replace(/^site\//, ""), sha256: sha, bytes: 4 }],
  };
  const row = {
    dataset_id: output.dataset_id,
    release_id: manifest.release_id,
    files: [{ path: output.path, sha256: "b".repeat(64), bytes: 4 }],
  };
  assert.equal(pinRowHeldByRelease(row, manifest), false);
  row.files[0].sha256 = sha;
  assert.equal(pinRowHeldByRelease(row, manifest), true);
});

test("propose advances a pin from the published manifest and check rejects a release that lacks those bytes", () => {
  const output = GATED_PIN_OUTPUTS.find((entry) => entry.dataset_id === "legislative-matter-lookup");
  const root = mkdtempSync(path.join(tmpdir(), "gated-pin-"));
  mkdirSync(path.join(root, path.dirname(output.pin)), { recursive: true });
  mkdirSync(path.join(root, path.dirname(output.path)), { recursive: true });
  const priorSha = "c".repeat(64);
  const nextSha = "d".repeat(64);
  writeFileSync(path.join(root, output.pin), `${JSON.stringify(pinDocument(output, "old-release", priorSha, 2), null, 2)}\n`);
  writeFileSync(path.join(root, output.path), `${JSON.stringify({ generated_at: "2026-01-02T00:00:00.000Z" })}\n`);
  const manifest = {
    dataset_id: output.dataset_id,
    release_id: "20260102T000000Z-dddddddddddd",
    files: [{ served_path: output.path.replace(/^site\//, ""), sha256: nextSha, bytes: 9 }],
  };
  const receipt = proposeGatedOutputPins({
    sourceRoot: root,
    worktree: root,
    datasets: [output],
    publish: () => ({ ok: true, manifest }),
  });
  assert.equal(receipt.status, "pinned");
  assert.equal(receipt.datasets[0].status, "advanced");
  const pin = JSON.parse(readFileSync(path.join(root, output.pin), "utf8"));
  assert.equal(pin.datasets[0].release_id, manifest.release_id);
  assert.equal(pin.datasets[0].files[0].sha256, nextSha);
  const held = checkGatedOutputPins({
    worktree: root,
    datasets: [output],
    readManifest: () => manifest,
  });
  assert.equal(held.ok, true);
  const missing = checkGatedOutputPins({
    worktree: root,
    datasets: [output],
    readManifest: () => ({ ...manifest, files: [{ served_path: "data/other.json", sha256: nextSha, bytes: 9 }] }),
  });
  assert.equal(missing.ok, false);
  const localOnly = proposeGatedOutputPins({
    sourceRoot: root,
    worktree: root,
    datasets: [output],
    publish: () => ({ ok: true, manifest: { dataset_id: output.dataset_id, release_id: "no-files" } }),
  });
  assert.equal(localOnly.status, "gap");
  assert.equal(JSON.parse(readFileSync(path.join(root, output.pin), "utf8")).datasets[0].release_id, manifest.release_id);
});

test("a hosted deferral restores a gated input and names the finding", () => {
  const input = GATED_PIN_INPUTS.find((entry) => entry.artifact_id === "meetings-domain");
  const root = mkdtempSync(path.join(tmpdir(), "gated-input-"));
  const file = path.join(root, input.path);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{\"rows\":1}\n");
  const snaps = [{ artifact_id: input.artifact_id, path: input.path, bytes: readFileSync(file) }];
  writeFileSync(file, "{\"rows\":2}\n");
  const restored = restoreDeferredGatedInputs(root, snaps);
  assert.deepEqual(restored, [input.artifact_id]);
  assert.equal(readFileSync(file, "utf8"), "{\"rows\":1}\n");
  assert.match(deferredGatedInputFinding(input.artifact_id), /advances its pin/);
});

test("district activity stamps built_at from input vintages", () => {
  const inputs = {
    boundaries: { boundary_vintage: "2026-01-01" },
    districtCorpora: {
      rules: { stamp_value: "2026-02-02T03:04:05.000Z" },
      meetings: { stamp_value: "2026-01-15T00:00:00.000Z" },
    },
  };
  assert.equal(districtActivityBuiltAt(inputs), "2026-02-02T03:04:05.000Z");
  assert.equal(districtActivityBuiltAt(inputs), districtActivityBuiltAt(inputs));
});
