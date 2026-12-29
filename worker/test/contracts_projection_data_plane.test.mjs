// The registered-contract projection lives in the R2 data store. Pages no
// longer uploads it, and a Worker's fetch to its own zone is not routed back
// through the Worker, so the public address answers with the Pages HTML
// fallback and a 200. These tests hold the contracts reads to the data store.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { executeContractsBrowse } from "../../capabilities/contracts.mjs";
import { executeContractsAnalysis } from "../../capabilities/contracts_analysis.mjs";
import {
  buildAnalyticalProjectionShardArtifacts,
  combineAnalyticalProjection,
} from "../../site/analytical_projection_shards.mjs";
import { workerContractsAnalysis, workerContractsBrowse } from "../src/contracts.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

const readFixture = (name) => JSON.parse(readFileSync(
  new URL(`../../test/fixtures/first-payment-timing/registered/${name}.json`, import.meta.url),
  "utf8",
));
const projection = combineAnalyticalProjection(readFixture("analytics_registered_contracts"), [readFixture("shard-000")]);
const population = new Set(projection.rows.map((row) => row.prime_contract_id)).size;
const { manifest, shards } = buildAnalyticalProjectionShardArtifacts(projection, { maxShardBytes: 12_000 });

let channelNumber = 0;
/** A data store holding the sharded projection, counting reads that overlap. */
function dataPlane({ missingShard = null } = {}) {
  const channel = `contracts-projection-${channelNumber += 1}`;
  const documents = new Map([
    ["data/analytics_registered_contracts.json", manifest],
    ...manifest.shards.map(({ path }, index) => [`data/${path}`, shards[index]]),
  ]);
  const objects = new Map();
  const routes = {};
  for (const [path, document] of documents) {
    const bytes = Buffer.from(JSON.stringify(document));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    routes[path] = {
      dataset_id: "contracts-registered",
      release_id: "20261228T000000Z-projectiontest",
      object_key: `objects/${sha256}`,
      sha256,
      bytes: bytes.length,
      content_type: "application/json; charset=utf-8",
    };
    if (path !== `data/${manifest.shards[missingShard]?.path}`) objects.set(`objects/${sha256}`, bytes);
  }
  objects.set(`channels/${channel}.json`, Buffer.from(JSON.stringify({ schema: CHANNEL_SCHEMA, channel, routes })));
  const activity = { open: 0, widest: 0 };
  return {
    activity,
    env: {
      DATA_PLANE_ENABLED: "true",
      DATA_PLANE_CHANNEL: channel,
      DATA_PLANE: {
        async get(key) {
          activity.open += 1;
          activity.widest = Math.max(activity.widest, activity.open);
          await new Promise((resolve) => setTimeout(resolve, 1));
          activity.open -= 1;
          const bytes = objects.get(key);
          return bytes ? { body: bytes, async json() { return JSON.parse(bytes.toString("utf8")); } } : null;
        },
      },
    },
  };
}

/** Every public address answers as Pages does for a file it does not hold. */
function pagesFallback(t) {
  t.mock.method(console, "error", () => {});
  return t.mock.method(globalThis, "fetch", async () => new Response("<!doctype html><title>CityScroll</title>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  }));
}

const publicProjectionReads = (fetchMock) => fetchMock.mock.calls
  .map(({ arguments: [input] }) => new URL(input?.url || input).pathname)
  .filter((path) => path.startsWith("/data/analytics_registered_contracts"));

test("contracts analysis answers from the whole population in the data store", async (t) => {
  assert.ok(shards.length > 1, "the fixture must span more than one shard");
  const fetchMock = pagesFallback(t);
  for (const input of [{}, { groupBy: "agency", measure: "current" }, { groupBy: "vendor" }]) {
    const { env, activity } = dataPlane();
    const result = await executeContractsAnalysis(workerContractsAnalysis(env), input);
    assert.equal(result.availability, "complete", JSON.stringify(input));
    assert.equal(result.population.contract_count, population);
    assert.equal(result.denominator.contract_count, population);
    assert.equal(result.population.snapshot_date, projection.snapshot_date);
    assert.equal(activity.widest, 1, "shards are read one at a time to bound memory");
  }
  assert.deepEqual(publicProjectionReads(fetchMock), []);
});

test("registered contracts browse reads the same population from the data store", async (t) => {
  const fetchMock = pagesFallback(t);
  const { env } = dataPlane();
  const result = await executeContractsBrowse(workerContractsBrowse(env), { population: "registered", limit: 2 });
  assert.equal(result.availability, "complete");
  assert.equal(result.total_matches, population);
  assert.deepEqual(publicProjectionReads(fetchMock), []);
});

test("a shard missing from the data store is unavailable, never a partial answer", async (t) => {
  pagesFallback(t);
  const { env } = dataPlane({ missingShard: 1 });
  const result = await executeContractsAnalysis(workerContractsAnalysis(env), {});
  assert.equal(result.availability, "unavailable");
  assert.equal(result.population, null);
});
