import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { districtActivityBuiltAt } from "../tools/lib/district_activity.mjs";
import {
  DEFER_GATED_PIN_INPUTS,
  deferredGatedInputFinding,
  deriveGatedPinInputs,
  GATED_OUTPUT_PIN_OWNER,
  GATED_PIN_INPUTS,
  GATED_PIN_OUTPUTS,
  listPinnedReleaseDatasets,
  namedHostedPinPublishers,
  pinRowHeldByRelease,
  deriveRebuildPinnedInputs,
  hostedHoldSnapshots,
  restoreHostedHold,
  restoreDeferredGatedInputs,
  restorePinnedReleaseBytes,
  snapshotDeclaredInputs,
  snapshotPinnedReleaseBytes,
} from "../tools/lib/gated_release_outputs.mjs";
import { INPUTS as AGENCY_ENTITY_INPUTS } from "../tools/build_agency_entity_publication.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import { checkGatedOutputPins, proposeGatedOutputPins } from "../tools/refresh_gated_output_pins.mjs";
import {
  derivedReleaseOutputs,
} from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";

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

test("pinned outputs are derived from the release-pin manifests", () => {
  const pinned = listPinnedReleaseDatasets(ROOT);
  assert.ok(pinned.length > GATED_PIN_OUTPUTS.length);
  const byId = new Map(pinned.map((row) => [row.dataset_id, row]));
  for (const output of GATED_PIN_OUTPUTS) {
    const row = byId.get(output.dataset_id);
    assert.ok(row, output.dataset_id);
    assert.ok(row.files.some((file) => file.path === output.path), output.path);
    assert.equal(row.pin, output.pin);
  }
  // A newly declared pin row must appear without editing a hand list.
  assert.equal(deriveGatedPinInputs(ROOT).length, GATED_PIN_INPUTS.length);
});

test("every pinned output has hosted deferral or a named hosted publisher", () => {
  const registry = JSON.parse(readFileSync(path.join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const committed = JSON.parse(readFileSync(path.join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8"));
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
  // The acquisition holds first-class inputs and rebuild-written inputs of a
  // pinned output together (restoreHostedHold restores both through
  // restoreDeferredGatedInputs) and names both in its receipt.
  assert.match(refresh, /hostedHoldSnapshots\(hostedRoot, gatedIds\)/);
  assert.match(refresh, /restoreHostedHold\(hostedRoot, holdSnaps\)/);
  assert.match(refresh, /deferred_pin_inputs/);
  assert.match(refresh, /deferred_rebuild_inputs/);
  assert.match(runner, /lookup-tail-release-pin\.json/);
  assert.match(runner, /org-entity-geo-release-pin\.json/);

  const advanceable = new Set(derivedReleaseOutputs(ROOT));
  for (const step of committed.rebuild_sequence || []) {
    for (const output of step.keeps_release_outputs || []) advanceable.add(output);
  }
  const deferredDatasets = new Set();
  for (const input of GATED_PIN_INPUTS) {
    for (const datasetId of input.feeds) deferredDatasets.add(datasetId);
  }
  const publishers = namedHostedPinPublishers(ROOT);
  const pinned = listPinnedReleaseDatasets(ROOT);
  assert.ok(GATED_PIN_INPUTS.length >= 8, "derived deferral covers more than the original hand list");
  assert.ok(GATED_PIN_INPUTS.some((row) => row.artifact_id === "rules-domain"));
  assert.ok(GATED_PIN_INPUTS.some((row) => row.artifact_id === "contracts-resident-snapshot"));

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
    assert.ok(input.feeds.length, input.artifact_id);
    assert.ok(input.feeds.every((id) => pinned.some((row) => row.dataset_id === id)), input.artifact_id);
    assert.match(deferredGatedInputFinding(input.artifact_id), /pinned outputs:/);
  }
  for (const row of pinned) {
    const canAdvance = row.files.some((file) => {
      if (advanceable.has(file.path)) return true;
      for (const entry of advanceable) {
        const prefix = entry.endsWith("/") ? entry : `${entry}/`;
        if (file.path.startsWith(prefix)) return true;
      }
      return false;
    });
    if (!canAdvance) {
      assert.ok(publishers.has(row.dataset_id), `${row.dataset_id} needs a named publisher`);
      continue;
    }
    assert.ok(
      deferredDatasets.has(row.dataset_id) || publishers.has(row.dataset_id),
      `${row.dataset_id} is hosted-advanceable but has neither deferral nor a named publisher`,
    );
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
  withTempDirSync("gated-pin", (root) => {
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
});

test("the agency entity publication is republished after the constellation and its pin row advances", () => {
  const ids = GATED_PIN_OUTPUTS.map((entry) => entry.dataset_id);
  const output = GATED_PIN_OUTPUTS.find((entry) => entry.dataset_id === "agency-entity-publication");
  assert.ok(output, "the entity publication is a gated output");
  assert.equal(output.pin, GATED_PIN_OUTPUTS.find((entry) => entry.dataset_id === "agency-constellation-lookup").pin);
  assert.equal(output.path, "site/data/agency_entity_publication.json");
  assert.equal(output.builder, "tools/build_agency_entity_publication.mjs");
  assert.ok(output.freshness_gates.includes("tools/build_agency_entity_publication.mjs"));
  assert.ok(ids.indexOf("agency-constellation-lookup") < ids.indexOf("agency-entity-publication"));
  assert.ok(Object.values(AGENCY_ENTITY_INPUTS).includes("site/data/agency_constellation_lookup.json"));
  assert.equal(namedHostedPinPublishers(ROOT).get("agency-entity-publication"), GATED_OUTPUT_PIN_OWNER);
  withTempDirSync("gated-entity-pin", (root) => {
    const constellation = GATED_PIN_OUTPUTS.find((entry) => entry.dataset_id === "agency-constellation-lookup");
    mkdirSync(path.join(root, path.dirname(output.pin)), { recursive: true });
    mkdirSync(path.join(root, path.dirname(output.path)), { recursive: true });
    const pin = {
      schema: "test",
      datasets: [
        pinDocument(constellation, "constellation-release", "e".repeat(64), 3).datasets[0],
        pinDocument(output, "old-entity-release", "c".repeat(64), 2).datasets[0],
      ],
    };
    writeFileSync(path.join(root, output.pin), `${JSON.stringify(pin, null, 2)}\n`);
    writeFileSync(path.join(root, output.path), `${JSON.stringify({ generated_at: "2026-01-02T00:00:00.000Z" })}\n`);
    const manifest = {
      dataset_id: output.dataset_id,
      release_id: "20260102T000000Z-eeeeeeeeeeee",
      files: [{ served_path: output.path.replace(/^site\//, ""), sha256: "f".repeat(64), bytes: 7 }],
    };
    const published = [];
    const receipt = proposeGatedOutputPins({
      sourceRoot: root,
      worktree: root,
      datasets: [output],
      publish: ({ dataset }) => {
        published.push(dataset.dataset_id);
        return { ok: true, manifest };
      },
    });
    assert.deepEqual(published, ["agency-entity-publication"]);
    assert.equal(receipt.status, "pinned");
    assert.equal(receipt.datasets[0].status, "advanced");
    const after = JSON.parse(readFileSync(path.join(root, output.pin), "utf8"));
    assert.equal(after.datasets[0].release_id, "constellation-release");
    assert.equal(after.datasets[1].release_id, manifest.release_id);
    assert.equal(after.datasets[1].files[0].sha256, "f".repeat(64));
    assert.equal(checkGatedOutputPins({ worktree: root, datasets: [output], readManifest: () => manifest }).ok, true);
  });
});

test("a hosted deferral restores a gated input and names the finding", () => {
  const input = GATED_PIN_INPUTS.find((entry) => entry.artifact_id === "meetings-domain");
  withTempDirSync("gated-input", (root) => {
  const file = path.join(root, input.path);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{\"rows\":1}\n");
  const snaps = [{ artifact_id: input.artifact_id, path: input.path, feeds: input.feeds, bytes: readFileSync(file) }];
  writeFileSync(file, "{\"rows\":2}\n");
  const restored = restoreDeferredGatedInputs(root, snaps);
  assert.deepEqual(restored.map((row) => row.artifact_id), [input.artifact_id]);
  assert.equal(readFileSync(file, "utf8"), "{\"rows\":1}\n");
  assert.match(deferredGatedInputFinding(input.artifact_id), /advances its pin/);
  assert.match(deferredGatedInputFinding(input.artifact_id), /process-conformance-lookup|district-activity/);
  });
});

test("a rebuild-written input of a pinned output is deferred", () => {
  const rows = deriveRebuildPinnedInputs(ROOT);
  const crosswalk = rows.find((row) => row.path === "worker/src/data/agency_crosswalk.json");
  assert.ok(crosswalk, "agency crosswalk is a tracked input of the pinned agency entity publication");
  assert.ok(crosswalk.feeds.includes("agency-entity-publication"));
  assert.equal(
    rows.find((row) => row.path === "worker/src/data/passport_ei_graph.json"),
    undefined,
    "retired static passport graph is no longer a tracked rebuild input",
  );
  assert.deepEqual(
    Object.values(AGENCY_ENTITY_INPUTS).sort(),
    [
      "site/data/agency_constellation_lookup.json",
      "site/data/entity_intelligence_shards/passport_graph.json",
      "worker/src/data/agency_crosswalk.json",
    ],
  );
  withTempDirSync("rebuild-input", (root) => {
    const rel = "worker/src/data/passport_ei_graph.json";
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{\"graph\":1}\n");
    const snaps = snapshotDeclaredInputs(root, [{ path: rel, feeds: ["agency-entity-publication"] }]);
    writeFileSync(file, "{\"graph\":2}\n");
    const restored = restoreDeferredGatedInputs(root, snaps);
    assert.deepEqual(restored.map((row) => row.path), [rel]);
    assert.equal(readFileSync(file, "utf8"), "{\"graph\":1}\n");
  });
});

test("a hosted acquisition holds a rebuild-written input of a pinned output for its whole run", () => {
  // Regression: the acquisition step's due entity-intelligence builder
  // restamped a tracked rebuild input before the rebuild took its snapshot,
  // so the rebuild "restored" the restamped bytes and the pinned agency
  // entity publication failed its freshness gate on the data PR.
  assert.ok(deriveRebuildPinnedInputs(ROOT).some((row) => row.path === "worker/src/data/agency_crosswalk.json"));
  withTempDirSync("acquisition-hold", (root) => {
    const rel = "worker/src/data/passport_ei_graph.json";
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{\"observed_on\":\"2026-12-10\"}\n");
    const snaps = hostedHoldSnapshots(root, [], [{ path: rel, feeds: ["agency-entity-publication"] }]);
    writeFileSync(file, "{\"observed_on\":\"2026-12-19\"}\n");
    const { deferredPinInputs, deferredRebuildInputs } = restoreHostedHold(root, snaps);
    assert.deepEqual(deferredPinInputs, []);
    assert.deepEqual(deferredRebuildInputs.map((row) => [row.path, row.feeds]), [[rel, ["agency-entity-publication"]]]);
    assert.match(deferredRebuildInputs[0].finding, /withheld rebuild input .*passport_ei_graph\.json \(pinned outputs: agency-entity-publication\)/);
    assert.equal(readFileSync(file, "utf8"), "{\"observed_on\":\"2026-12-10\"}\n");
  });
});

test("a hosted rebuild can restore an undeclared pinned output advance", () => {
  withTempDirSync("pinned-output", (root) => {
    const rel = "site/data/agency_constellation_lookup.json";
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{\"pin\":1}\n");
    const snaps = snapshotPinnedReleaseBytes(root, [rel]);
    writeFileSync(file, "{\"pin\":2}\n");
    const restored = restorePinnedReleaseBytes(root, snaps, [rel]);
    assert.deepEqual(restored, [rel]);
    assert.equal(readFileSync(file, "utf8"), "{\"pin\":1}\n");
  });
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
