import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GRAPH = "site/data/committee_graph_lookup.json";
const WORKER_GRAPH = "worker/src/data/committee_graph_lookup.json";
const RECEIPT = "site/data/committee_graph/verification_receipts/committee_sample_2026-08-12.json";
const INPUTS = [
  "site/data/person_hub_lookup.json",
  "site/data/official_committee_memberships_lookup.json",
  GRAPH,
  WORKER_GRAPH,
  RECEIPT,
];

// The builder resolves its root from its own location, so a disposable root
// holds a copy of the script, links to its read-only modules, and copies of the
// data it reads and writes. The real committed artifacts are never touched.
function disposableRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), "committee-graph-"));
  mkdirSync(path.join(dir, "tools"), { recursive: true });
  copyFileSync(path.join(ROOT, "tools/build_committee_graph.mjs"), path.join(dir, "tools/build_committee_graph.mjs"));
  mkdirSync(path.join(dir, "worker/src"), { recursive: true });
  symlinkSync(path.join(ROOT, "worker/src/lib"), path.join(dir, "worker/src/lib"));
  mkdirSync(path.join(dir, "site"), { recursive: true });
  symlinkSync(path.join(ROOT, "site/committee_graph.mjs"), path.join(dir, "site/committee_graph.mjs"));
  for (const relative of INPUTS) {
    mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
    copyFileSync(path.join(ROOT, relative), path.join(dir, relative));
  }
  return dir;
}

// Every Legistar request answers 403, as the publisher did from December 6.
const REFUSING_FETCH = "data:text/javascript,"
  + encodeURIComponent("globalThis.fetch = async () => new Response('forbidden', { status: 403 });");

test("a refused Legistar sample keeps the last reviewed committee graph and fails the step", () => {
  const dir = disposableRoot();
  try {
    const before = Object.fromEntries([GRAPH, WORKER_GRAPH, RECEIPT].map((rel) => [rel, readFileSync(path.join(dir, rel), "utf8")]));
    assert.equal(JSON.parse(before[GRAPH]).publication, "published", "fixture precondition: the committed graph is published");

    const run = spawnSync(process.execPath, ["--import", REFUSING_FETCH, path.join(dir, "tools/build_committee_graph.mjs")], {
      env: { ...process.env, LEGISTAR_API_TOKEN: "test-token-not-a-secret", COMMITTEE_RETRIEVED_AT: "2026-12-08T19:03:25Z" },
      encoding: "utf8",
    });

    assert.notEqual(run.status, 0, `the step must report failure, got status ${run.status}`);
    assert.match(run.stderr, /retaining the last reviewed committee graph/);
    for (const [rel, text] of Object.entries(before)) {
      assert.equal(readFileSync(path.join(dir, rel), "utf8"), text, `${rel} must be left as reviewed`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
