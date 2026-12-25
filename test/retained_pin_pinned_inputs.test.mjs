import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  LOOKUP_TAIL_PIN,
  ORG_ENTITY_GEO_PIN,
  RETAINED_DERIVED_PINNED_INPUTS,
} from "../tools/lib/linked_release_generation.mjs";
import { runPinnedInputGatedPropose } from "../tools/refresh_retained_pin_generations.mjs";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, body);
  }
}

test("agency constellation declares entity-intelligence as a pinned input", () => {
  const inputs = RETAINED_DERIVED_PINNED_INPUTS["agency-constellation-lookup"];
  assert.ok(inputs?.length >= 1);
  assert.ok(inputs.some((row) =>
    row.dataset_id === "entity-intelligence-lookup"
    && row.pin === ORG_ENTITY_GEO_PIN
    && row.path === "site/data/entity_intelligence_lookup.json"));
  assert.ok(inputs.some((row) =>
    row.dataset_id === "entity-intelligence-shards-passport-graph"
    && row.pin === LOOKUP_TAIL_PIN
    && row.path === "site/data/entity_intelligence_shards/passport_graph.json"));
});

test("retained pin propose refuses to publish constellation built from unpinned entity-intelligence", () => {
  const root = mkdtempSync(join(tmpdir(), "retained-pin-unpinned-ei-"));
  try {
    const constellationPath = "site/data/agency_constellation_lookup.json";
    const eiPath = "site/data/entity_intelligence_lookup.json";
    const graphPath = "site/data/entity_intelligence_shards/passport_graph.json";
    const priorConstellation = '{"as_of":"2026-12-10","agencies":[]}\n';
    const nextConstellation = '{"as_of":"2026-12-19","agencies":[{"slug":"city-university-of-new-york"}]}\n';
    const pinnedEi = '{"generated_at":"2026-12-10T23:27:18.786Z"}\n';
    const localEi = '{"generated_at":"2026-12-25T09:35:02.992Z"}\n';
    const pinnedGraph = '{"observed_on":"2026-12-10"}\n';

    writeTree(root, {
      [constellationPath]: nextConstellation,
      [eiPath]: localEi,
      [graphPath]: pinnedGraph,
      "site/data/source_contracts.json": JSON.stringify({
        first_class_artifacts: [{
          id: "agency-constellation",
          public_artifact_path: constellationPath,
          vintage_fields: ["as_of"],
        }],
      }),
      [ORG_ENTITY_GEO_PIN]: `${JSON.stringify({
        schema: "cityscroll.org_entity_geo_release_pin.v1",
        datasets: [{
          dataset_id: "entity-intelligence-lookup",
          release_id: "objects-pinned-ei",
          files: [{ path: eiPath, sha256: sha256Hex(pinnedEi), bytes: Buffer.byteLength(pinnedEi) }],
        }],
      }, null, 2)}\n`,
      [LOOKUP_TAIL_PIN]: `${JSON.stringify({
        schema: "cityscroll.lookup_tail_release_pin.v1",
        datasets: [
          {
            dataset_id: "agency-constellation-lookup",
            release_id: "prior-constellation",
            files: [{
              path: constellationPath,
              sha256: sha256Hex(priorConstellation),
              bytes: Buffer.byteLength(priorConstellation),
            }],
          },
          {
            dataset_id: "entity-intelligence-shards-passport-graph",
            release_id: "pinned-graph",
            files: [{ path: graphPath, sha256: sha256Hex(pinnedGraph), bytes: Buffer.byteLength(pinnedGraph) }],
          },
        ],
      }, null, 2)}\n`,
    });

    const calls = [];
    const decision = runPinnedInputGatedPropose({
      sourceRoot: root,
      worktree: root,
      datasets: [{
        artifact_id: "agency-constellation",
        dataset_id: "agency-constellation-lookup",
        pin: LOOKUP_TAIL_PIN,
        path: constellationPath,
      }],
      companions: [],
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        calls.push(args);
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
          dataset_id: "agency-constellation-lookup",
          release_id: "should-not-publish",
          previous_release_id: "prior-constellation",
          changed: true,
        }));
        return { status: 0 };
      },
    });

    assert.equal(calls.length, 0, "must not upload a constellation built from unpinned entity-intelligence");
    assert.equal(decision.status, "gap", JSON.stringify(decision.gaps));
    assert.deepEqual(decision.gaps, [{
      dataset_id: "agency-constellation-lookup",
      reason: "unpinned_input",
    }]);
    const pin = JSON.parse(readFileSync(join(root, LOOKUP_TAIL_PIN), "utf8"));
    const row = pin.datasets.find((entry) => entry.dataset_id === "agency-constellation-lookup");
    assert.equal(row.release_id, "prior-constellation");
    assert.equal(row.files[0].sha256, sha256Hex(priorConstellation));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained pin propose publishes constellation when pinned entity-intelligence matches", () => {
  const root = mkdtempSync(join(tmpdir(), "retained-pin-pinned-ei-"));
  try {
    const constellationPath = "site/data/agency_constellation_lookup.json";
    const eiPath = "site/data/entity_intelligence_lookup.json";
    const graphPath = "site/data/entity_intelligence_shards/passport_graph.json";
    const priorConstellation = '{"as_of":"2026-12-10","agencies":[]}\n';
    const nextConstellation = '{"as_of":"2026-12-10","agencies":[{"slug":"education"}]}\n';
    const pinnedEi = '{"generated_at":"2026-12-10T23:27:18.786Z"}\n';
    const pinnedGraph = '{"observed_on":"2026-12-10"}\n';

    writeTree(root, {
      [constellationPath]: nextConstellation,
      [eiPath]: pinnedEi,
      [graphPath]: pinnedGraph,
      "site/data/source_contracts.json": JSON.stringify({
        first_class_artifacts: [{
          id: "agency-constellation",
          public_artifact_path: constellationPath,
          vintage_fields: ["as_of"],
        }],
      }),
      [ORG_ENTITY_GEO_PIN]: `${JSON.stringify({
        schema: "cityscroll.org_entity_geo_release_pin.v1",
        datasets: [{
          dataset_id: "entity-intelligence-lookup",
          release_id: "objects-pinned-ei",
          files: [{ path: eiPath, sha256: sha256Hex(pinnedEi), bytes: Buffer.byteLength(pinnedEi) }],
        }],
      }, null, 2)}\n`,
      [LOOKUP_TAIL_PIN]: `${JSON.stringify({
        schema: "cityscroll.lookup_tail_release_pin.v1",
        datasets: [
          {
            dataset_id: "agency-constellation-lookup",
            release_id: "prior-constellation",
            files: [{
              path: constellationPath,
              sha256: sha256Hex(priorConstellation),
              bytes: Buffer.byteLength(priorConstellation),
            }],
          },
          {
            dataset_id: "entity-intelligence-shards-passport-graph",
            release_id: "pinned-graph",
            files: [{ path: graphPath, sha256: sha256Hex(pinnedGraph), bytes: Buffer.byteLength(pinnedGraph) }],
          },
        ],
      }, null, 2)}\n`,
    });

    const calls = [];
    const decision = runPinnedInputGatedPropose({
      sourceRoot: root,
      worktree: root,
      datasets: [{
        artifact_id: "agency-constellation",
        dataset_id: "agency-constellation-lookup",
        pin: LOOKUP_TAIL_PIN,
        path: constellationPath,
      }],
      companions: [],
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        calls.push(args);
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
          dataset_id: "agency-constellation-lookup",
          release_id: "fresh-constellation",
          previous_release_id: "prior-constellation",
          changed: true,
        }));
        return { status: 0 };
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(decision.status, "proposed", JSON.stringify(decision.gaps));
    const pin = JSON.parse(readFileSync(join(root, LOOKUP_TAIL_PIN), "utf8"));
    const row = pin.datasets.find((entry) => entry.dataset_id === "agency-constellation-lookup");
    assert.equal(row.release_id, "fresh-constellation");
    assert.equal(row.files[0].sha256, sha256Hex(nextConstellation));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
