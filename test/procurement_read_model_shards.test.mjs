import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildSharedProcurementReadModel } from "../site/shared_procurement_read_model.mjs";
import { buildCommunityBoardMeetingIndexShardArtifacts } from "../site/community_board_meeting_index_shards.mjs";
import {
  buildSharedProcurementReadModelShardArtifacts,
  combineSharedProcurementReadModel,
  SHARED_PROCUREMENT_READ_MODEL_SHARD_SCHEMA,
} from "../site/procurement_read_model_shards.mjs";
import { buildProcurementArtifacts, deriveFromModel } from "../tools/build_shared_procurement_read_model.mjs";
import { MAX_PAGES_FILE_BYTES, publishedSourceFiles } from "../tools/check_pages_bundle_sizes.mjs";
import {
  buildCheckReceipt,
  sha256,
  verifyFromCheckReceipt,
} from "../tools/lib/generated_artifact_check_receipt.mjs";
import { readCommunityBoardMeetingIndex } from "../tools/lib/community_board_meeting_index_io.mjs";

const guard = new URL("../tools/check_pages_bundle_sizes.mjs", import.meta.url);
const ROOT = new URL("../", import.meta.url).pathname;

function record(id, snapshot) {
  return {
    source_system: "checkbook_contracts",
    source_system_id: id,
    content_hash: `hash:${id}`,
    normalized_snapshot: JSON.stringify(snapshot),
    raw_snapshot: JSON.stringify(snapshot),
    ingested_at: "2026-08-20T00:00:00Z",
  };
}

test("shards retain the read-model contract and round-trip rows and observations", () => {
  const model = buildSharedProcurementReadModel({
    sourceRecords: [
      record("contract:one", { id: "CTONE", title: "One", vendor: "Vendor One" }),
      record("contract:two", { id: "CTTWO", title: "Two", vendor: "Vendor Two" }),
    ],
    generatedAt: "2026-08-20T00:00:00Z",
  });
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model, { maxShardBytes: 4_000 });
  const roundTrip = combineSharedProcurementReadModel(artifacts.manifest, artifacts.shards);

  assert.equal(artifacts.manifest.schema, "cityscroll.shared_procurement_read_model.v1");
  assert.equal(artifacts.manifest.version, 1);
  assert.equal(artifacts.manifest.shard_schema, SHARED_PROCUREMENT_READ_MODEL_SHARD_SCHEMA);
  assert.ok(artifacts.shards.length >= 2);
  assert.deepEqual(roundTrip.rows, model.rows);
  assert.deepEqual(roundTrip.observations, model.observations);
  assert.deepEqual(roundTrip.coherence_receipt, model.coherence_receipt);
  for (const shard of artifacts.shards) {
    assert.ok(Buffer.byteLength(`${JSON.stringify(shard, null, 2)}\n`) <= 4_000);
  }
});

test("the guard passes the committed served payload", () => {
  const workerWorkflow = readFileSync(new URL("../.github/workflows/deploy-worker.yml", import.meta.url), "utf8");
  assert.match(workerWorkflow, /tools\/worker_deploy_guard\.mjs/);
  assert.match(workerWorkflow, /64 MiB uncompressed budget/);
  // The guard bounds what the deploy serves. Against a built payload every file
  // in it is served, so --site-dir measures all of them; against the source tree
  // it has to skip what site/_config.yml keeps out of the payload, or it reports
  // a build input as an oversized served file. The limit is the same either way.
  const committed = spawnSync(process.execPath, [guard.pathname, "--source-dir", "."], { encoding: "utf8" });
  assert.equal(committed.status, 0, committed.stderr);
});

test("the served payload set skips what the payload manifest excludes", () => {
  const served = publishedSourceFiles(ROOT).map((file) => file.relativePath);
  // A tracked build input the payload excludes is not a served file, whatever
  // its size: no browser route, Pages handler or Worker endpoint fetches it.
  assert.equal(
    served.includes("data/procurement_spine_sources.json"),
    false,
    "the acquisition spine is excluded from the payload, so the guard must not measure it",
  );
  assert.ok(served.length > 0, "the served payload set is not empty");
});

test("a payload-included file over the limit still fails the guard", () => {
  const root = mkdtempSync(join(tmpdir(), "cityscroll-pages-served-"));
  try {
    mkdirSync(join(root, "site", "data"), { recursive: true });
    // A payload that excludes one oversized file and includes another. Only the
    // included one is a served file, so only it may fail the guard.
    writeFileSync(join(root, "site", "_config.yml"), "exclude:\n  - data/excluded.json\n");
    writeFileSync(join(root, "site", "index.html"), "<!doctype html>\n");
    writeFileSync(join(root, "site", "data", "excluded.json"), Buffer.alloc(MAX_PAGES_FILE_BYTES + 1));
    writeFileSync(join(root, "site", "data", "served.json"), Buffer.alloc(MAX_PAGES_FILE_BYTES + 1));

    const result = spawnSync(process.execPath, [guard.pathname, "--source-dir", root], { encoding: "utf8" });
    assert.notEqual(result.status, 0, "an oversized served file fails");
    assert.match(result.stderr, /served\.json/);
    assert.doesNotMatch(result.stderr, /excluded\.json/);
    assert.match(result.stderr, /24 MiB guard/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pages bundle guard fails a planted oversized file in a built payload", () => {
  const root = mkdtempSync(join(tmpdir(), "cityscroll-pages-size-"));
  try {
    mkdirSync(join(root, "data"));
    const planted = join(root, "data", "too-large.json");
    writeFileSync(planted, Buffer.alloc(MAX_PAGES_FILE_BYTES + 1));
    const result = spawnSync(process.execPath, [guard.pathname, "--site-dir", root], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /too-large\.json/);
    assert.match(result.stderr, /24 MiB guard/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("community-board meeting index round-trips through bounded shards", () => {
  const index = readCommunityBoardMeetingIndex(new URL(
    "../site/data/community_board_meeting_index.json",
    import.meta.url,
  ));
  const artifacts = buildCommunityBoardMeetingIndexShardArtifacts(index);
  assert.equal(artifacts.manifest.schema, "cityscroll.community_board_meeting_index.v1");
  assert.equal(artifacts.manifest.shard_schema, "cityscroll.community_board_meeting_index_shard.v1");
  assert.equal(artifacts.manifest.shards.length, artifacts.shards.length);
  assert.equal(artifacts.shards.flatMap((shard) => shard.kind === "rows" ? shard.entries : []).length, index.rows.length);
  assert.ok(artifacts.shards.every((shard) => Buffer.byteLength(`${JSON.stringify(shard, null, 2)}\n`) < 16 * 1024 * 1024));
});

function coldBuildFixture() {
  const spine = {
    generated_at: "2026-08-20T00:00:00Z",
    rows: {
      checkbook_contracts: [
        {
          id: "CT-SHARD-1",
          contract_id: "CT-SHARD-1",
          pin: "PIN-SHARD-1",
          status: "registered",
          selection_bucket: "new_unique",
          prime_vendor: "Vendor One",
          agency: "Agency",
          current: 100,
          registered: "2026-08-01",
        },
        {
          id: "CT-SHARD-2",
          contract_id: "CT-SHARD-2",
          pin: "PIN-SHARD-2",
          status: "registered",
          selection_bucket: "new_unique",
          prime_vendor: "Vendor Two",
          agency: "Agency",
          current: 200,
          registered: "2026-08-02",
        },
      ],
    },
    receipts: {},
  };
  const awards = {
    materialized_at: "2026-08-20T00:00:00Z",
    rows: [{
      request_id: "20260820001",
      pin: "PIN-SHARD-1",
      title: "Award one",
    }],
  };
  const options = {
    nativeFixtures: { fixtures: [] },
    retainedFamilies: null,
    spineBytes: Buffer.from(JSON.stringify(spine)),
    awardsBytes: Buffer.from(JSON.stringify(awards)),
    mtaBytes: null,
  };
  return {
    build: (overrides = {}) => buildProcurementArtifacts(spine, awards, { ...options, ...overrides }),
    serialized: (value) => `${JSON.stringify(value, null, 2)}\n`,
    spine,
    awards,
    options,
  };
}

test("the cold generator's indexed joins match model, digest, notice subjects, browse and shard round-trip", () => {
  const fixture = coldBuildFixture();
  const first = fixture.build();
  const second = fixture.build();

  assert.deepEqual(first.model.rows, second.model.rows);
  assert.deepEqual(first.browse, second.browse);
  assert.deepEqual(first.digest, second.digest);
  assert.equal(
    first.model.coherence_receipt.source_model_fingerprint,
    second.model.coherence_receipt.source_model_fingerprint,
  );
  assert.equal(first.model.rows.length, 2);
  assert.equal(first.browse.rows.length, 2);
  assert.equal(first.model.counts.identity_edges, first.model.identity_edges.length);

  const artifacts = buildSharedProcurementReadModelShardArtifacts(first.model);
  const roundTrip = combineSharedProcurementReadModel(artifacts.manifest, artifacts.shards);
  assert.deepEqual(roundTrip.rows, first.model.rows);
  assert.deepEqual(roundTrip.observations, first.model.observations);
  assert.deepEqual(roundTrip.coherence_receipt, first.model.coherence_receipt);
  assert.equal(
    artifacts.noticeSubjects.by_notice["20260820001"]?.[0]?.procurement_id,
    "procurement:contract:CTSHARD1",
  );
  assert.equal(
    artifacts.noticeSubjects.by_notice["20260820001"]?.[0]?.href,
    first.browse.rows.find((row) => row.procurement_id === "procurement:contract:CTSHARD1")
      ?.canonical_href
      ?? "/procurements/procurement%3Acontract%3ACTSHARD1",
  );
  assert.deepEqual(deriveFromModel(first.model), { browse: first.browse, digest: first.digest });

  const changed = fixture.build({
    spineBytes: Buffer.from(`${JSON.stringify(fixture.spine)} `),
  });
  assert.notEqual(
    changed.model.coherence_receipt.source_model_fingerprint,
    first.model.coherence_receipt.source_model_fingerprint,
  );
  assert.notDeepEqual(changed.model.coherence_receipt, first.model.coherence_receipt);
});

test("a changed generator, changed input digest, or corrupt shard invalidates the receipt-only path", () => {
  const fixture = coldBuildFixture();
  const { model } = fixture.build();
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  const root = mkdtempSync(join(tmpdir(), "cityscroll-procurement-receipt-"));
  try {
    const shardDir = "site/data/shared_procurement_read_model";
    mkdirSync(join(root, shardDir), { recursive: true });
    const manifestPath = "site/data/shared_procurement_read_model.json";
    writeFileSync(join(root, manifestPath), fixture.serialized(artifacts.manifest));
    const expectedNames = new Set(artifacts.manifest.shards.map((descriptor) => descriptor.path.split("/").at(-1)));
    artifacts.manifest.shards.forEach((descriptor, index) => {
      writeFileSync(join(root, "site/data", descriptor.path), fixture.serialized(artifacts.shards[index]));
    });
    const inputs = { "site/data/procurement_spine_sources.json": sha256("pinned-spine") };
    const receipt = buildCheckReceipt({
      generator: "tools/build_shared_procurement_read_model.mjs",
      generatedAt: model.generated_at,
      rowCount: model.rows.length,
      generatorFingerprint: "generator-1",
      inputs,
      groups: [{
        artifactLabel: "stale procurement artifact",
        shardLabel: "stale procurement shard",
        shardDir,
        expectedNames,
        outputs: artifacts.manifest.shards.map((descriptor, index) => [
          `site/data/${descriptor.path}`,
          fixture.serialized(artifacts.shards[index]),
        ]),
      }],
    });
    const verify = (overrides = {}) => verifyFromCheckReceipt({
      receipt,
      root,
      generator: "tools/build_shared_procurement_read_model.mjs",
      generatorFingerprint: "generator-1",
      inputs,
      ...overrides,
    });
    assert.deepEqual(verify(), { current: true, rowCount: model.rows.length, stale: [] });

    assert.equal(verify({ generatorFingerprint: "generator-2" }), null, "a changed generator cannot reuse the receipt");
    assert.equal(verify({ inputs: { "site/data/procurement_spine_sources.json": sha256("changed-spine") } }), null,
      "changed inputs are a cache miss, not stale reuse");
    assert.equal(verify({ receipt: null }), null, "an absent receipt is a cache miss");
    assert.equal(verify({ receipt: { ...receipt, schema: "something.else.v1" } }), null);

    const corruptPath = join(root, "site/data", artifacts.manifest.shards[0].path);
    writeFileSync(corruptPath, "{\"rows\":[]}\n");
    const corrupt = verify();
    assert.equal(corrupt.current, false);
    assert.ok(corrupt.stale.some((entry) => entry.includes(artifacts.manifest.shards[0].path)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
