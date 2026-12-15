import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import pagesWorker from "../site/_worker.js";

const deployment = "https://deploy.example.test";
const dataOrigin = "https://data.example.test";
const dataset = "/data/land_project_catalog.json";
const deploymentRoutes = JSON.parse(readFileSync(new URL("../site/_routes.json", import.meta.url), "utf8"));
const landDatasets = [
  "/data/bbl_mappluto_centroids_lookup.json",
  "/data/land_outcomes_seed.json",
  dataset,
  "/data/zap_bbl_warehouse_lookup.json",
  "/data/zap_projects_warehouse_lookup.json",
];
const fixture = { projects: [{ project_id: "fixture-project" }] };

const appShell = () => new Response("<!doctype html><title>App shell</title>", {
  headers: { "Content-Type": "text/html; charset=utf-8" },
});

function deploymentWithAssets(assetResponse, releaseResponse = () => Response.json(fixture)) {
  const assetReads = [];
  const releaseReads = [];
  const env = {
    ASSETS: {
      fetch(request) {
        assetReads.push(request);
        return assetResponse();
      },
    },
    DATA_PLANE_ORIGIN: dataOrigin,
    DATA_PLANE_FETCH(url, options) {
      releaseReads.push({ url, method: options.method });
      return releaseResponse(options);
    },
  };
  return {
    assetReads,
    releaseReads,
    load: (path, method = "GET") => pagesWorker.fetch(new Request(deployment + path, { method }), env),
  };
}

test("Pages invokes the edge for the retired Land map datasets", () => {
  for (const path of landDatasets) assert.ok(deploymentRoutes.include.includes(path), path);
  assert.ok(!deploymentRoutes.include.includes("/data/*"));
});

test("a deployment missing the Land map assets serves the published datasets instead of the app shell", async () => {
  const { load, assetReads, releaseReads } = deploymentWithAssets(appShell);
  for (const path of landDatasets) {
    const response = await load(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Content-Type"), /^application\/json\b/);
    assert.deepEqual(await response.json(), fixture);
  }
  assert.deepEqual(assetReads.map(({ url }) => url), landDatasets.map((path) => deployment + path));
  assert.deepEqual(releaseReads, landDatasets.map((path) => ({ url: dataOrigin + path, method: "GET" })));
});

test("an asset hit stays on the deployment and unrelated requests make no release read", async () => {
  const bundled = deploymentWithAssets(() => Response.json(fixture));
  const response = await bundled.load(dataset);
  assert.deepEqual(await response.json(), fixture);
  assert.deepEqual(bundled.releaseReads, []);

  const unrelated = deploymentWithAssets(appShell);
  await unrelated.load("/data/unrelated.json");
  assert.deepEqual(unrelated.releaseReads, []);
});

test("a missing release leaves the data path unavailable even if an origin returns the app shell", async () => {
  for (const missing of [() => new Response(null, { status: 404 }), appShell]) {
    const { load } = deploymentWithAssets(appShell, missing);
    assert.equal((await load(dataset)).status, 404);
  }
});

test("a HEAD request preserves the method through the asset and release reads", async () => {
  const { load, assetReads, releaseReads } = deploymentWithAssets(appShell, () => new Response(null, {
    headers: { "Content-Type": "application/json" },
  }));
  const response = await load(dataset, "HEAD");
  assert.equal(response.status, 200);
  assert.equal(response.body, null);
  assert.equal(assetReads[0].method, "HEAD");
  assert.deepEqual(releaseReads, [{ url: dataOrigin + dataset, method: "HEAD" }]);
});
