import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SITE_NODE_SHARD_WEIGHTS_RELATIVE,
  assignSiteNodeShards,
  listSiteNodeTestFiles,
  loadSiteNodeShardWeights,
} from "../tools/site_node_shards.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = readdirSync(join(ROOT, "test"))
  .filter((name) => name.endsWith(".test.mjs"))
  .map((name) => `test/${name}`)
  .sort();
const WEIGHTS = loadSiteNodeShardWeights(ROOT);

test("every test file lands in exactly one shard for shard counts 1 to 6", () => {
  assert.deepEqual(listSiteNodeTestFiles(ROOT), FILES);
  for (let count = 1; count <= 6; count += 1) {
    const shards = assignSiteNodeShards(FILES, WEIGHTS, count);
    assert.equal(shards.length, count);
    // Equal sorted lists prove both coverage and disjointness: a repeat would lengthen the left side.
    assert.deepEqual(shards.flatMap((shard) => shard.files).sort(), FILES, `${count} shards`);
  }
});

test("the assignment does not depend on input order", () => {
  const expected = assignSiteNodeShards(FILES, WEIGHTS, 4);
  assert.deepEqual(assignSiteNodeShards(FILES, WEIGHTS, 4), expected);
  assert.deepEqual(assignSiteNodeShards([...FILES].reverse(), WEIGHTS, 4), expected);
});

test("longest files go first, ties go to the lowest shard, and shard 1 honors its reserve", () => {
  const weights = { default_seconds: 1, reserve_first_seconds: 5, seconds: { a: 4, b: 4, c: 3 } };
  assert.deepEqual(assignSiteNodeShards(["c", "b", "a"], weights, 2), [
    { shard: 1, files: ["c"], seconds: 8 },
    { shard: 2, files: ["a", "b"], seconds: 8 },
  ]);
  assert.deepEqual(assignSiteNodeShards(["c", "b", "a"], weights, 2, { reserveFirstSeconds: 0 }), [
    { shard: 1, files: ["a", "c"], seconds: 7 },
    { shard: 2, files: ["b"], seconds: 4 },
  ]);
});

test("unlisted files use the default weight and stale weights are ignored", () => {
  const weights = { default_seconds: 0.5, reserve_first_seconds: 0, seconds: { known: 2, removed: 900 } };
  const shards = assignSiteNodeShards(["known", "new"], weights, 2);
  assert.deepEqual(shards, [
    { shard: 1, files: ["known"], seconds: 2 },
    { shard: 2, files: ["new"], seconds: 0.5 },
  ]);
});

test("an empty shard is an error", () => {
  assert.throws(() => assignSiteNodeShards(["test/one.test.mjs"], WEIGHTS, 2), /selected no test files/);
});

test("committed weights keep the slowest of four shards within 25% of the mean", () => {
  const loads = assignSiteNodeShards(FILES, WEIGHTS, 4).map((shard) => shard.seconds);
  const mean = loads.reduce((sum, seconds) => sum + seconds, 0) / loads.length;
  assert.ok(Math.max(...loads) <= 1.25 * mean, `predicted shard file-seconds: ${loads.join(", ")}`);
});

test("the CLI prints the assigned files and rejects an out-of-range shard", () => {
  const run = (...args) => execFileSync(process.execPath, [join(ROOT, "tools/site_node_shards.mjs"), ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const expected = assignSiteNodeShards(FILES, WEIGHTS, 4)[1].files;
  assert.deepEqual(run("--shard", "2", "--shard-count", "4").trimEnd().split("\n"), expected);
  assert.throws(() => run("--shard", "5", "--shard-count", "4"), /exceeds --shard-count/);
});

test("the unit workflow and history prefetch share the assignment", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.ok(workflow.includes(
    "mapfile -t shard_files < <(node tools/site_node_shards.mjs --shard ${{ matrix.shard }} --shard-count ${{ matrix.shard_count }})",
  ));
  assert.doesNotMatch(workflow, /index % \$\{\{ matrix\.shard_count \}\}/);

  const requirements = readFileSync(join(ROOT, "ops/unit_history/requirements.mjs"), "utf8");
  assert.match(requirements, /import \{[^}]*\bassignSiteNodeShards\b[^}]*\} from "\.\.\/\.\.\/tools\/site_node_shards\.mjs"/);
  assert.match(requirements, /assignSiteNodeShards\(listSiteNodeTestFiles\(root\), loadSiteNodeShardWeights\(\), shardCount\)/);
  assert.doesNotMatch(requirements, /% shardCount/);
});

test("the weights manifest is sorted and names test files", () => {
  const source = readFileSync(join(ROOT, SITE_NODE_SHARD_WEIGHTS_RELATIVE), "utf8");
  assert.equal(source, `${JSON.stringify(WEIGHTS, null, 2)}\n`);
  const paths = Object.keys(WEIGHTS.seconds);
  assert.deepEqual(paths, [...paths].sort());
  for (const path of paths) assert.match(path, /^test\/[^/]+\.test\.mjs$/);
});
