// A refresh commits read models derived from the procurement release group it
// hydrated. Pull request checks rebuild the model from the pinned inputs
// instead. These tests keep the two bound: the refresh must refuse to publish
// from a group of another input vintage, and its declared rebuild set must
// cover every committed artifact those checks re-derive.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  coveredByPublishedPaths,
  publicationInputBlockers,
  publishedPaths,
  readRegistry,
} from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import {
  describeGroupReproducibility,
  hydratedGroupReproducibility,
} from "../tools/lib/procurement_release_input.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
  sourceCohortFromBytes,
} from "../tools/lib/procurement_index_coherence.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HYDRATED = { state: "hydrated", receipt: { group_id: "group-a" }, message: null };
const ABSENT = { state: "absent", receipt: null, message: null };

function bytes(label) {
  return { spineBytes: Buffer.from(`spine ${label}`), awardsBytes: Buffer.from(`awards ${label}`), mtaBytes: Buffer.from("mta") };
}

// A checkout holding `checkout` inputs beside a model sealed from `sealed`.
async function withTree(checkout, sealed, run) {
  const root = mkdtempSync(path.join(tmpdir(), "group-reproducibility-"));
  try {
    for (const [relative, content] of [
      [SPINE_SOURCE_PATH, checkout.spineBytes],
      [AWARDS_SOURCE_PATH, checkout.awardsBytes],
      [MTA_SOURCE_PATH, checkout.mtaBytes],
      [READ_MODEL_PATH, JSON.stringify({ source_cohort: sealed ? sourceCohortFromBytes(sealed) : null })],
    ]) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), content);
    }
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a group sealed from the checkout's own inputs is reproducible", async () => {
  await withTree(bytes("pinned"), bytes("pinned"), (root) => {
    const result = hydratedGroupReproducibility(root, { hydration: HYDRATED });
    assert.equal(result.reproducible, true);
    assert.deepEqual(result.mismatched, []);
    assert.deepEqual(describeGroupReproducibility(result), []);
  });
});

test("a group sealed from a later input vintage than the pinned inputs blocks publication", async () => {
  await withTree(bytes("pinned"), bytes("later"), async (root) => {
    const result = hydratedGroupReproducibility(root, { hydration: HYDRATED });
    assert.equal(result.reproducible, false);
    assert.deepEqual(result.mismatched.map((row) => row.role), ["spine", "awards"]);
    assert.equal(result.group_id, "group-a");
    const blockers = await publicationInputBlockers(root, { hydration: HYDRATED });
    assert.ok(blockers.length >= 3);
    assert.match(blockers[0], /group-a cannot be reproduced/);
    assert.ok(blockers.some((line) => line.includes(SPINE_SOURCE_PATH)));
  });
});

test("an unsealed, stale or unreadable hydrated group never counts as reproducible", async () => {
  await withTree(bytes("pinned"), null, (root) => {
    assert.equal(hydratedGroupReproducibility(root, { hydration: HYDRATED }).reproducible, false);
    const stale = hydratedGroupReproducibility(root, {
      hydration: { state: "stale", receipt: { group_id: "group-a" }, message: "digest moved" },
    });
    assert.equal(stale.reproducible, false);
    assert.ok(describeGroupReproducibility(stale).includes("digest moved"));
  });
});

test("a checkout that did not hydrate a group has nothing to reconcile", async () => {
  await withTree(bytes("pinned"), bytes("later"), async (root) => {
    assert.equal(hydratedGroupReproducibility(root, { hydration: ABSENT }).reproducible, true);
    assert.deepEqual(await publicationInputBlockers(root, { hydration: ABSENT }), []);
  });
});

test("the hosted rebuild checks its inputs before it rebuilds or certifies anything", () => {
  const source = readFileSync(path.join(REPO_ROOT, "ops/first-class-refresh/rebuild-committed-read-models.mjs"), "utf8");
  const main = source.slice(source.indexOf("async function main(argv)"));
  const gate = main.indexOf("await publicationInputBlockers(ROOT)");
  assert.ok(gate > 0, "the hosted rebuild must gate on reproducible inputs");
  assert.ok(gate < main.indexOf("const rebuild = (inputBlockers)"), "the gate runs before the rebuild sequence");
  assert.ok(gate < main.indexOf('"publishable=true\\n"'), "the gate runs before publication is certified");
  const guarded = main.slice(main.lastIndexOf("if (isolatePublication) {", gate), gate);
  assert.ok(!guarded.includes("}"), "the gate applies to every isolated publication run");
});

// The artifacts a refreshed-data pull request failed on when its read models
// were derived from a group of another vintage: each owning builder must be a
// declared rebuild step, and each committed output must be a published path.
const DERIVED_ARTIFACTS = [
  { builder: "tools/build_served_coverage_snapshot.mjs", outputs: ["site/data/served_coverage_snapshot.json", "docs/evidence/served-coverage/census.json"] },
  { builder: "tools/build_agency_constellation_documents.mjs", outputs: ["site/agencies"] },
  { builder: "tools/build_keyword_search_index.mjs", outputs: ["worker/src/data/keyword_search_index_shards/manifest.json"] },
  { builder: "worker/scripts/build_remote_mcp_evidence.mjs", outputs: ["artifacts/capability-spine/remote-mcp.json"] },
  { builder: "tools/evaluate_comparative_signals.mjs", outputs: ["docs/evidence/comparative-signal-evaluation.json", "docs/evidence/comparative-signal-evaluation.md"] },
  { builder: "tools/build_process_conformance.mjs", outputs: ["site/data/process_conformance.json"] },
  { builder: "tools/backtest_procurement_intent_radar.mjs", outputs: ["warehouse/fixtures/procurement-intent-radar/corpus_backtest.v1.json", "warehouse/fixtures/procurement-intent-radar/corpus_coverage.v1.json"] },
  { builder: "tools/build_shared_procurement_read_model.mjs", outputs: ["site/data/procurement_browse_rows.json"] },
];

test("the declared rebuild set covers the committed artifacts derived from refreshed datasets", () => {
  const registry = readRegistry(REPO_ROOT);
  const rebuilt = new Set(registry.rebuild_sequence.flatMap((step) => step.covers ?? []));
  const paths = publishedPaths(registry);
  for (const { builder, outputs } of DERIVED_ARTIFACTS) {
    assert.ok(rebuilt.has(builder), `${builder} must be rebuilt by the refresh`);
    for (const output of outputs) {
      assert.ok(coveredByPublishedPaths(output, paths), `${output} must be a published path`);
    }
  }
  assert.deepEqual(registry.verification.map((entry) => entry.family).sort(), ["site-node", "static-standards", "worker"]);
});
