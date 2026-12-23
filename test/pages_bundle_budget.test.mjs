import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  MAX_PAGES_FILE_BYTES,
  MAX_PAGES_FILE_COUNT,
  PAGES_FILE_COUNT_HEADROOM,
  PAGES_FILE_HEADROOM_BYTES,
  checkPagesFileCount,
  oversizedPublishedSourceFiles,
  publishedSourceFiles,
  topDirectoryFileCounts,
} from "../tools/check_pages_bundle_sizes.mjs";
import {
  DEFAULT_ANALYTICAL_PROJECTION_SHARD_MAX_BYTES,
  buildAnalyticalProjectionShardArtifacts,
  combineAnalyticalProjection,
} from "../site/analytical_projection_shards.mjs";
import {
  DEFAULT_PROCUREMENT_BROWSE_POPULATION_SHARD_MAX_BYTES,
  buildProcurementBrowsePopulationShardArtifacts,
  combineProcurementBrowsePopulation,
} from "../site/procurement_browse_population_shards.mjs";

const ROOT = new URL("../", import.meta.url).pathname;

function fixtureSite(files, config) {
  const root = mkdtempSync(join(tmpdir(), "pages-budget-"));
  mkdirSync(join(root, "site", "data"), { recursive: true });
  writeFileSync(join(root, "site", "index.html"), "<!doctype html>\n");
  writeFileSync(join(root, "site", "_config.yml"), config);
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(root, "site", name), Buffer.alloc(bytes, 0x20));
  }
  return root;
}

test("an excluded data artifact leaves the published payload, oversize and all", () => {
  const oversize = MAX_PAGES_FILE_BYTES + 1024;
  const root = fixtureSite(
    { "data/huge.json": oversize, "data/small.json": 16 },
    "include:\n  - _routes.json\n\nexclude:\n  - tools\n",
  );
  try {
    assert.deepEqual(
      oversizedPublishedSourceFiles(root).map((finding) => finding.relativePath),
      ["data/huge.json"],
    );

    writeFileSync(
      join(root, "site", "_config.yml"),
      "include:\n  - _routes.json\n\nexclude:\n  - data/huge.json\n  - tools\n",
    );
    assert.deepEqual(oversizedPublishedSourceFiles(root), []);
    assert.deepEqual(
      publishedSourceFiles(root).map((file) => file.relativePath).sort(),
      ["data/small.json", "index.html"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The production build refreshes source data on the runner before it builds, so
// a pull request measures a smaller copy of every refreshed artifact than the
// deploy publishes. A committed file already close to the hard 24 MiB ceiling
// is therefore a deploy that fails on a day nobody changed it, which is exactly
// how the monolithic Contracts Browse projection took production down. Hold the
// committed payload to the headroom mark so that growth is caught here.
test("every published file this checkout carries keeps its refresh headroom", () => {
  const beyondHeadroom = publishedSourceFiles(ROOT)
    .filter((file) => file.bytes > PAGES_FILE_HEADROOM_BYTES)
    .map((file) => `${file.relativePath} (${(file.bytes / (1024 * 1024)).toFixed(2)} MiB)`);
  assert.deepEqual(
    beyondHeadroom,
    [],
    "a published file above the 18 MiB headroom mark can be pushed past the 24 MiB Pages guard "
    + "by a build-time source refresh: shard it, slim it, or exclude it from site/_config.yml",
  );
});

test("the Contracts Browse projection is not published", () => {
  const published = publishedSourceFiles(ROOT);
  assert.equal(
    published.some((file) => file.relativePath === "data/procurement_browse_rows.json"),
    false,
    "site/data/procurement_browse_rows.json is a builder input and repository artifact; the "
    + "bounded manifest, query rows and full-row shards are the read path",
  );
  assert.deepEqual(
    published.filter((file) => file.relativePath.startsWith("data/procurement_browse_rows_population/"))
      .map((file) => file.relativePath),
    [],
    "the population shards follow the index they belong to: builder inputs, not published files",
  );
});

// The Browse projection is not published, but it is tracked, and the size guard
// measures every file under site/ as well as the built payload. Hold it to the
// same index-and-shards shape so a source refresh cannot grow one file past the
// per-file ceiling again.
test("the Contracts Browse projection is a bounded index over row shards", () => {
  const indexPath = join(ROOT, "site/data/procurement_browse_rows.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  assert.equal(
    Object.prototype.hasOwnProperty.call(index, "rows"),
    false,
    "the committed document is the index: its rows belong in the shards it names, or a build-time "
    + "source refresh puts it back over the 24 MiB Pages guard",
  );
  assert.ok(Array.isArray(index.shards) && index.shards.length, "the index must name its shards");
  assert.ok(
    statSync(indexPath).size < 1024 * 1024,
    "the index must stay a small document beside the shards that carry the rows",
  );

  const directory = join(ROOT, "site/data/procurement_browse_rows_population");
  assert.deepEqual(
    readdirSync(directory).sort(),
    index.shards.map((descriptor) => descriptor.path.split("/").at(-1)).sort(),
    "every shard the index names is on disk, and no shard is on disk that it does not name",
  );
  assert.deepEqual(
    index.shards
      .map((descriptor) => ({ path: descriptor.path, bytes: statSync(join(ROOT, "site/data", descriptor.path)).size }))
      .filter((shard) => shard.bytes > DEFAULT_PROCUREMENT_BROWSE_POPULATION_SHARD_MAX_BYTES)
      .map((shard) => `${shard.path} (${(shard.bytes / (1024 * 1024)).toFixed(2)} MiB)`),
    [],
    "a shard over the 18 MiB ceiling has lost its refresh headroom under the 24 MiB Pages guard",
  );
});

// The two families that took production down on 2026-09-06. The registered
// contract population outgrew the Pages per-file limit when its builder stopped
// accepting its own field-stripped output, and the acquisition spine outgrew it
// on the same refresh. Both are held to their fixed shape here so the next
// growth fails in this suite rather than at deploy.
test("the meetings cohort is served from the data plane and is not a Pages upload", () => {
  const excluded = [
    "data/community_board_meeting_index.json",
    "data/community_board_meeting_index",
    "data/shared_meeting_read_model.json",
    "data/shared_meeting_read_model",
    "data/community_board_budget_register.json",
    "data/community_board_budget_register",
    "data/meeting-geography-backfill",
  ];
  const config = readFileSync(join(ROOT, "site/_config.yml"), "utf8");
  for (const entry of excluded) {
    assert.match(config, new RegExp(`^  - ${entry.replaceAll(".", "\\.")}$`, "m"));
  }
  const published = publishedSourceFiles(ROOT).map((file) => file.relativePath);
  for (const entry of excluded) {
    assert.equal(
      published.some((path) => path === entry || path.startsWith(`${entry}/`)),
      false,
      `${entry} must not be uploaded by Pages`,
    );
  }
});

test("the lookup tail cohort is served from the data plane and is not a Pages upload", () => {
  const registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const excluded = registry.datasets
    .filter((dataset) => dataset.tier === "wave4")
    .flatMap((dataset) => dataset.paths)
    .map((entry) => entry.replace(/^site\//, ""));
  assert.ok(excluded.length >= 30);
  const config = readFileSync(join(ROOT, "site/_config.yml"), "utf8");
  for (const entry of excluded) {
    assert.match(config, new RegExp(`^  - ${entry.replaceAll(".", "\\.")}$`, "m"));
  }
  const published = publishedSourceFiles(ROOT).map((file) => file.relativePath);
  for (const entry of excluded) {
    assert.equal(
      published.some((path) => path === entry || path.startsWith(`${entry}/`)),
      false,
      `${entry} must not be uploaded by Pages`,
    );
  }
  assert.equal(published.includes("data/neighborhood_gazetteer.json"), true);
});

test("the organization, entity, and geography cohort is served from the data plane and is not a Pages upload", () => {
  const excluded = [
    "data/agency_obligations_lookup.json",
    "data/committee_graph_lookup.json",
    "data/district_activity.json",
    "data/entity_intelligence_lookup.json",
    "data/sbs_certified_businesses.json",
    "data/sbs_certified_businesses",
    "data/zap_bbl_warehouse_lookup.json",
  ];
  const config = readFileSync(join(ROOT, "site/_config.yml"), "utf8");
  for (const entry of excluded) {
    assert.match(config, new RegExp(`^  - ${entry.replaceAll(".", "\\.")}$`, "m"));
  }
  const published = publishedSourceFiles(ROOT).map((file) => file.relativePath);
  for (const entry of excluded) {
    assert.equal(
      published.some((path) => path === entry || path.startsWith(`${entry}/`)),
      false,
      `${entry} must not be uploaded by Pages`,
    );
  }
});

test("the contracts and awards cohort is served from the data plane and is not a Pages upload", () => {
  const excluded = [
    "data/analytics_registered_contracts.json",
    "data/analytics_registered_contracts",
    "data/analytics_payments.json",
    "data/ocp_awards_warehouse_lookup.json",
    "data/procurement_spine_sources.json",
  ];
  const config = readFileSync(join(ROOT, "site/_config.yml"), "utf8");
  for (const entry of excluded) {
    assert.match(config, new RegExp(`^  - ${entry.replaceAll(".", "\\.")}$`, "m"));
  }
  const published = publishedSourceFiles(ROOT).map((file) => file.relativePath);
  for (const entry of excluded) {
    assert.equal(
      published.some((path) => path === entry || path.startsWith(`${entry}/`)),
      false,
      `${entry} must not be uploaded by Pages`,
    );
  }
});

test("the registered-contract projection index stays a bounded shard manifest on disk", () => {
  const indexPath = join(ROOT, "site/data/analytics_registered_contracts.json");
  if (!existsSync(indexPath)) return;
  const document = JSON.parse(readFileSync(indexPath, "utf8"));
  assert.equal(
    Object.prototype.hasOwnProperty.call(document, "rows"),
    false,
    "the index names its shards; inline rows would put the document back over the Pages per-file guard",
  );
  assert.ok(Array.isArray(document.shards) && document.shards.length, "the index must name its shards");
  assert.ok(statSync(indexPath).size < 1024 * 1024, "the index must stay a small document");
  const shardDir = join(ROOT, "site/data/analytics_registered_contracts");
  const onDisk = readdirSync(shardDir).filter((name) => name.endsWith(".json")).sort();
  assert.deepEqual(
    onDisk,
    document.shards.map((descriptor) => descriptor.path.split("/").pop()).sort(),
    "every shard the index names is on disk, and no shard is on disk that it does not name",
  );
  for (const name of onDisk) {
    const bytes = statSync(join(shardDir, name)).size;
    assert.ok(
      bytes <= DEFAULT_ANALYTICAL_PROJECTION_SHARD_MAX_BYTES,
      `${name} is ${bytes} bytes, over the 18 MiB shard ceiling`,
    );
  }
});

test("the acquisition spine is a build input, not a published file", () => {
  assert.equal(
    publishedSourceFiles(ROOT).some((file) => file.relativePath === "data/procurement_spine_sources.json"),
    false,
    "site/data/procurement_spine_sources.json is read from the repository by the procurement, "
    + "entity-intelligence and crosswalk builders; no route fetches it, and publishing it puts a "
    + "refresh-grown copy back over the Pages per-file guard",
  );
});

test("the frozen retained-contract corpus is a build input, not a published file", () => {
  assert.equal(
    publishedSourceFiles(ROOT).some((file) => (
      file.relativePath === "data/passport_sources/retained_contract_families.json"
    )),
    false,
    "the retained contract-family corpus feeds the shared procurement model; detail routes read "
    + "the generated manifest and shards, so the frozen source must not become a public data route",
  );
});

test("a population too large for one shard is split, and an unsplittable row is refused", () => {
  const row = (id) => ({ prime_contract_id: id, purpose: "x".repeat(4096) });
  const projection = {
    schema: "cityscroll.analytics_registered_contracts.v1",
    generated_at: "2026-09-06T00:00:00.000Z",
    rows: Array.from({ length: 64 }, (_, index) => row(`CT-${index}`)),
  };
  const { manifest, shards } = buildAnalyticalProjectionShardArtifacts(projection, { maxShardBytes: 64 * 1024 });
  assert.ok(manifest.shards.length > 1, "a population past the ceiling is split across shards");
  assert.equal(manifest.row_count, projection.rows.length);
  assert.deepEqual(manifest.shards.filter((descriptor) => descriptor.bytes > 64 * 1024), []);
  assert.deepEqual(combineAnalyticalProjection(manifest, shards), projection, "the split round-trips exactly");

  assert.throws(
    () => buildAnalyticalProjectionShardArtifacts({ rows: [row("CT-HUGE")] }, { maxShardBytes: 512 }),
    /above the 512-byte shard ceiling/,
    "a row larger than a whole shard fails the build with the path that cannot be split",
  );
});

test("a Browse population too large for one shard is split, and an unsplittable row is refused", () => {
  const row = (id) => ({ procurement_id: id, short_title: "x".repeat(4096) });
  const population = {
    schema: "cityscroll.procurement_browse_rows.v1",
    generated_at: "2026-09-06T00:00:00.000Z",
    row_count: 64,
    rows: Array.from({ length: 64 }, (_, index) => row(`procurement:contract:CT-${index}`)),
  };
  const { manifest, shards } = buildProcurementBrowsePopulationShardArtifacts(population, { maxShardBytes: 64 * 1024 });
  assert.ok(manifest.shards.length > 1, "a population past the ceiling is split across shards");
  assert.deepEqual(manifest.shards.filter((descriptor) => descriptor.bytes > 64 * 1024), []);
  assert.deepEqual(combineProcurementBrowsePopulation(manifest, shards), population, "the split round-trips exactly");

  assert.throws(
    () => buildProcurementBrowsePopulationShardArtifacts({ rows: [row("procurement:contract:CT-HUGE")] }, { maxShardBytes: 512 }),
    /above the 512-byte shard ceiling/,
    "a row larger than a whole shard fails the build with the path that cannot be split",
  );
});

test("Pages file-count guard enforces ceiling under 20,000 files and reports top directories", () => {
  assert.ok(PAGES_FILE_COUNT_HEADROOM < MAX_PAGES_FILE_COUNT && MAX_PAGES_FILE_COUNT < 20_000);
  const under = checkPagesFileCount(Array.from({ length: 14_946 }, (_, i) => ({ path: `/site/a/${i}.js` })));
  assert.equal(under.exceedsLimit, false);
  assert.equal(under.exceedsHeadroom, false);

  const warned = checkPagesFileCount(Array.from({ length: PAGES_FILE_COUNT_HEADROOM + 1 }, (_, i) => ({ path: `/site/a/${i}.js` })));
  assert.equal(warned.exceedsLimit, false);
  assert.equal(warned.exceedsHeadroom, true);

  const over = checkPagesFileCount(Array.from({ length: MAX_PAGES_FILE_COUNT + 1 }, (_, i) => ({ path: `/site/a/${i}.js` })));
  assert.equal(over.exceedsLimit, true);

  const dirs = topDirectoryFileCounts(
    [
      { path: "/tmp/s/_v/g1/a.js" },
      { path: "/tmp/s/_v/g1/b.js" },
      { path: "/tmp/s/data/x.json" },
      { path: "/tmp/s/index.html" },
    ],
    "/tmp/s",
  );
  assert.deepEqual(dirs[0], { directory: "_v/g1", count: 2 });

  const published = publishedSourceFiles(ROOT);
  assert.equal(
    checkPagesFileCount(published).exceedsLimit,
    false,
    `published source file count (${published.length}) must stay well below ${MAX_PAGES_FILE_COUNT}`,
  );
  // CLI exits 0 on the current source tree and prints the file count check.
  const out = execFileSync(process.execPath, [join(ROOT, "tools/check_pages_bundle_sizes.mjs"), "--source-dir", ROOT], {
    encoding: "utf8",
  });
  assert.match(out, /files <= 19000/);
});
