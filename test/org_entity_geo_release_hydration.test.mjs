import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  PIN_SCHEMA,
  hydrateOrgEntityGeoRelease,
  orgEntityGeoOverlayPath,
  publicDataPath,
  writeSingleDatasetPin,
} from "../tools/hydrate_org_entity_geo_release.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const SAMPLE_PATH = "site/data/district_activity.json";

function digestOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pinFor(bytes, path = SAMPLE_PATH) {
  return {
    schema: PIN_SCHEMA,
    origin: "https://cityscroll.org",
    datasets: [{
      dataset_id: "district-activity",
      release_id: "20261211T153353Z-4d2ce00ae9ff",
      files: [{ path, sha256: digestOf(bytes), bytes: bytes.length }],
    }],
  };
}

function writePin(root, pin) {
  const path = join(root, "pin.json");
  writeFileSync(path, `${JSON.stringify(pin)}\n`);
  return path;
}

async function withServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function r2Headers(release) {
  return {
    "content-type": "application/json",
    "x-cityscroll-data-plane": "r2",
    "x-cityscroll-data-release": release,
  };
}

test("public data paths drop the site prefix and reject traversal", () => {
  assert.equal(publicDataPath(SAMPLE_PATH), "/data/district_activity.json");
  assert.throws(() => publicDataPath("site/data/../secrets.json"), /refusing org-entity-geo path/);
});

test("object reads satisfy the pin without touching the channel path", async () => {
  const body = Buffer.from('{"schema":"pinned"}\n');
  const seen = [];
  const server = await withServer((request, response) => {
    seen.push(request.url);
    if (request.url === `/data/objects/${digestOf(body)}`) {
      response.writeHead(200, r2Headers("ignored"));
      response.end(body);
      return;
    }
    response.writeHead(500);
    response.end("path should not be read");
  });
  try {
    await withTempDir("org-entity-geo-hydrate", async (root) => {
      const receipt = await hydrateOrgEntityGeoRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.mode, "pin");
      assert.equal(receipt.sources.object, 1);
      assert.equal(readFileSync(join(root, SAMPLE_PATH)).toString(), body.toString());
      assert.equal(
        readFileSync(join(root, ".artifacts/org-entity-geo-release-baseline", SAMPLE_PATH)).toString(),
        body.toString(),
      );
      assert.deepEqual(seen, [`/data/objects/${digestOf(body)}`]);
    });
  } finally {
    await server.close();
  }
});

test("a missing object falls back to the channel path and checks the release", async () => {
  const body = Buffer.from('{"schema":"channel"}\n');
  const server = await withServer((request, response) => {
    if (request.url.startsWith("/data/objects/")) {
      response.writeHead(404);
      response.end("missing");
      return;
    }
    assert.equal(request.url, "/data/district_activity.json");
    response.writeHead(200, r2Headers("district-activity@20261211T153353Z-4d2ce00ae9ff"));
    response.end(body);
  });
  try {
    await withTempDir("org-entity-geo-hydrate", async (root) => {
      const receipt = await hydrateOrgEntityGeoRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.sources.path, 1);
      assert.equal(readFileSync(join(root, SAMPLE_PATH)).toString(), body.toString());
    });
  } finally {
    await server.close();
  }
});

test("r2-group-head plane is accepted on channel fallback", async () => {
  const body = Buffer.from('{"schema":"group-head"}\n');
  const server = await withServer((request, response) => {
    if (request.url.startsWith("/data/objects/")) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, {
      "x-cityscroll-data-plane": "r2-group-head",
      "x-cityscroll-data-release": "district-activity@20261211T153353Z-4d2ce00ae9ff",
    });
    response.end(body);
  });
  try {
    await withTempDir("org-entity-geo-group-head", async (root) => {
      const receipt = await hydrateOrgEntityGeoRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.sources.path, 1);
    });
  } finally {
    await server.close();
  }
});

test("channel bytes that are not the pinned release are refused", async () => {
  const body = Buffer.from('{"schema":"channel"}\n');
  const cases = [
    { headers: { "x-cityscroll-data-plane": "pages", "x-cityscroll-data-release": "district-activity@20261211T153353Z-4d2ce00ae9ff" }, body, message: /not served by the data plane/ },
    { headers: r2Headers("district-activity@other"), body, message: /does not match pin/ },
    { headers: r2Headers("district-activity@20261211T153353Z-4d2ce00ae9ff"), body: Buffer.from("nope"), message: /do not match the pin/ },
  ];
  await withTempDir("org-entity-geo-hydrate", async (root) => {
    for (const item of cases) {
      const server = await withServer((request, response) => {
        if (request.url.startsWith("/data/objects/")) {
          response.writeHead(404);
          response.end();
          return;
        }
        response.writeHead(200, item.headers);
        response.end(item.body);
      });
      try {
        await assert.rejects(
          () => hydrateOrgEntityGeoRelease({
            root,
            pinPath: writePin(root, pinFor(body)),
            origin: server.origin,
            disposableTree: true,
          }),
          item.message,
        );
      } finally {
        await server.close();
      }
    }
  });
});

test("fixture mode copies the compact tree and does not use the network", async () => {
  await withTempDir("org-entity-geo-hydrate", async (root) => {
    const receipt = await hydrateOrgEntityGeoRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/org-entity-geo"),
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    assert.equal(receipt.file_count, 20);
    assert.equal(receipt.sources.fixtures, 20);
    const manifest = JSON.parse(readFileSync(join(root, "site/data/district_activity.json"), "utf8"));
    assert.equal(manifest.fixture, true);
  });
});

test("hydration refuses to replace a checkout unless the tree is disposable", async () => {
  await withTempDir("org-entity-geo-hydrate", async (root) => {
    await assert.rejects(
      () => hydrateOrgEntityGeoRelease({ root, pinPath: "pin.json" }),
      /--disposable-tree/,
    );
  });
  const run = spawnSync(process.execPath, ["tools/hydrate_org_entity_geo_release.mjs"], { cwd: REPO, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--disposable-tree/);
});

test("the committed pin records the verified organization, entity, and geography releases", () => {
  const pin = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/org-entity-geo-release-pin.json"), "utf8"));
  assert.equal(pin.schema, PIN_SCHEMA);
  assert.equal(pin.origin, "https://cityscroll.org");
  assert.deepEqual(pin.datasets.map((dataset) => dataset.dataset_id), [
    "sbs-certified-businesses",
    "entity-intelligence-lookup",
    "district-activity",
    "committee-graph-lookup",
    "agency-obligations-lookup",
    "zap-bbl-warehouse-lookup",
  ]);
  const registry = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const contracts = JSON.parse(readFileSync(join(REPO, "site/data/source_contracts.json"), "utf8"));
  const filesByDataset = new Map();
  for (const dataset of pin.datasets) {
    assert.match(dataset.release_id, /^(?:\d{8}T\d{6}Z|objects)-[a-f0-9]{12}$/, dataset.dataset_id);
    assert.ok(dataset.files.length >= 1, dataset.dataset_id);
    const entry = registry.datasets.find((row) => row.dataset_id === dataset.dataset_id);
    assert.equal(entry.git_commit, false, dataset.dataset_id);
    assert.ok((entry.owner_files || []).length > 0, dataset.dataset_id);
    for (const file of dataset.files) {
      assert.match(file.sha256, /^[a-f0-9]{64}$/, file.path);
      assert.ok(Number.isInteger(file.bytes) && file.bytes > 0, file.path);
      const covered = entry.paths.some((root) => file.path === root || file.path.startsWith(`${root}/`));
      assert.equal(covered, true, file.path);
    }
    filesByDataset.set(dataset.dataset_id, new Set(dataset.files.map((entry) => entry.path)));
  }
  assert.ok(filesByDataset.get("district-activity").has(SAMPLE_PATH), SAMPLE_PATH);
  assert.ok(
    filesByDataset.get("zap-bbl-warehouse-lookup").has("site/data/zap_bbl_warehouse_lookup.json"),
    "site/data/zap_bbl_warehouse_lookup.json",
  );
  assert.ok(
    filesByDataset.get("entity-intelligence-lookup").has("site/data/entity_intelligence_lookup.json"),
    "site/data/entity_intelligence_lookup.json",
  );
  const sbsPaths = filesByDataset.get("sbs-certified-businesses");
  assert.ok(sbsPaths.has("site/data/sbs_certified_businesses.json"), "site/data/sbs_certified_businesses.json");
  assert.ok(sbsPaths.has("site/data/sbs_certified_businesses/facets.json"), "site/data/sbs_certified_businesses/facets.json");
  assert.ok(sbsPaths.has("site/data/sbs_certified_businesses/names.json"), "site/data/sbs_certified_businesses/names.json");
  assert.ok(
    [...sbsPaths].some((path) => /^site\/data\/sbs_certified_businesses\/rows-.*\.json$/.test(path)),
    "sbs-certified-businesses must include at least one rows-*.json shard",
  );
  for (const id of ["sbs-certified-businesses", "committee-graph", "agency-obligations", "zap-bbl"]) {
    const artifact = contracts.first_class_artifacts.find((row) => row.id === id);
    assert.equal(artifact.freshness_source, "served_release", id);
  }
});

test("a built site overlay receives the hydrated cohort and nothing else", async () => {
  await withTempDir("org-entity-geo-overlay", async (root) => {
    const siteDir = join(root, "_site");
    mkdirSync(siteDir);
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><title>site</title>\n");
    const receipt = await hydrateOrgEntityGeoRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/org-entity-geo"),
      overlaySiteDir: "_site",
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    const overlaid = readFileSync(join(siteDir, "data/district_activity.json"), "utf8");
    assert.match(overlaid, /"fixture":\s*true/);
    assert.equal(readFileSync(join(root, SAMPLE_PATH), "utf8"), overlaid);
    assert.equal(orgEntityGeoOverlayPath(siteDir, "site/data/zap_bbl_warehouse_lookup.json"), join(siteDir, "data/zap_bbl_warehouse_lookup.json"));
    assert.throws(() => orgEntityGeoOverlayPath(siteDir, "site/data/../secret.json"), /refusing org-entity-geo path/);
    assert.equal(readFileSync(join(siteDir, "index.html"), "utf8").includes("site"), true);
  });
});

test("builds hydrate the pin after contracts and before geography", () => {
  const build = readFileSync(join(REPO, "tools/build_cloudflare_pages.mjs"), "utf8");
  const contractsAt = build.indexOf('runNode(sourceDir, "hydrate_contracts_awards_release.mjs"');
  const orgAt = build.indexOf('runNode(sourceDir, "hydrate_org_entity_geo_release.mjs"');
  const geographyAt = build.indexOf('runNode(sourceDir, "build_bbl_mappluto_centroids.mjs"');
  assert.ok(contractsAt > 0 && orgAt > contractsAt && geographyAt > orgAt);
  const workflow = readFileSync(join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  const refreshContracts = workflow.indexOf("node tools/hydrate_contracts_awards_release.mjs --disposable-tree");
  const refreshOrg = workflow.indexOf("node tools/hydrate_org_entity_geo_release.mjs --disposable-tree");
  const refreshProcurement = workflow.indexOf("node tools/hydrate_procurement_release.mjs --group-id head --disposable-tree");
  assert.ok(refreshContracts > 0 && refreshContracts < refreshOrg && refreshOrg < refreshProcurement);
});

test("a single-dataset restore pins only that dataset and keeps the cohort baseline separate", () => withTempDir("org-entity-geo-subset-", (root) => {
  const pinPath = "ops/first-class-refresh/org-entity-geo-release-pin.json";
  const pin = pinFor(Buffer.from("{}\n"));
  pin.datasets.push({ dataset_id: "entity-intelligence-lookup", release_id: "r1", files: [{ path: "site/data/entity_intelligence_lookup.json", sha256: "a".repeat(64), bytes: 3 }] });
  mkdirSync(join(root, "ops/first-class-refresh"), { recursive: true });
  writeFileSync(join(root, pinPath), JSON.stringify(pin));

  const subset = writeSingleDatasetPin(root, pinPath, "entity-intelligence-lookup");
  const written = JSON.parse(readFileSync(join(root, subset.pinPath), "utf8"));
  assert.deepEqual(written.datasets.map((row) => row.dataset_id), ["entity-intelligence-lookup"]);
  assert.equal(written.schema, PIN_SCHEMA);
  assert.notEqual(subset.baselineDir, ".artifacts/org-entity-geo-release-baseline");
  assert.throws(() => writeSingleDatasetPin(root, pinPath, "absent-dataset"), /exactly one non-empty dataset/);
}));
