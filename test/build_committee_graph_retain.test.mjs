import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GRAPH = "site/data/committee_graph_lookup.json";
const RECEIPT = "site/data/committee_graph/verification_receipts/committee_sample_2026-08-12.json";

// The builder resolves its root from its own location, so a disposable root
// holds a copy of the script, links to its read-only modules, and copies of the
// data it reads and writes. The real committed artifacts are never touched.
function disposableRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), "committee-graph-"));
  mkdirSync(path.join(dir, "tools"), { recursive: true });
  copyFileSync(path.join(ROOT, "tools/build_committee_graph.mjs"), path.join(dir, "tools/build_committee_graph.mjs"));
  symlinkSync(path.join(ROOT, "tools/build_upcoming_council_meetings_snapshot.mjs"),
    path.join(dir, "tools/build_upcoming_council_meetings_snapshot.mjs"));
  mkdirSync(path.join(dir, "worker/src"), { recursive: true });
  symlinkSync(path.join(ROOT, "worker/src/lib"), path.join(dir, "worker/src/lib"));
  mkdirSync(path.join(dir, "site"), { recursive: true });
  symlinkSync(path.join(ROOT, "site/committee_graph.mjs"), path.join(dir, "site/committee_graph.mjs"));
  const fixtures = path.join(ROOT, "test/fixtures/committee-co-service");
  mkdirSync(path.join(dir, "site/data"), { recursive: true });
  for (const name of ["person_hub_lookup.json", "official_committee_memberships_lookup.json"]) {
    copyFileSync(path.join(fixtures, name), path.join(dir, "site/data", name));
  }
  writeFileSync(path.join(dir, GRAPH), gunzipSync(readFileSync(path.join(fixtures, "committee_graph_lookup.json.gz"))));
  mkdirSync(path.dirname(path.join(dir, RECEIPT)), { recursive: true });
  copyFileSync(path.join(ROOT, RECEIPT), path.join(dir, RECEIPT));
  return dir;
}

// Make a credential that fails at the publisher distinguishable from a missing credential.
const REFUSING_FETCH = "data:text/javascript,"
  + encodeURIComponent(`globalThis.fetch = async (url) => {
    if (new URL(url).searchParams.get("token") !== "fixture-token") {
      return new Response("missing fixture token", { status: 401 });
    }
    return new Response("forbidden", { status: 403 });
  };`);

test("a refused Legistar sample keeps the last reviewed committee graph and fails the step", () => {
  const dir = disposableRoot();
  try {
    const before = Object.fromEntries([GRAPH, RECEIPT].map((rel) => [rel, readFileSync(path.join(dir, rel), "utf8")]));
    assert.equal(JSON.parse(before[GRAPH]).publication, "published", "fixture precondition: the committed graph is published");

    const tokenFile = path.join(dir, "fixture-token");
    writeFileSync(tokenFile, "fixture-token\n");
    const run = spawnSync(process.execPath, ["--import", REFUSING_FETCH, path.join(dir, "tools/build_committee_graph.mjs")], {
      env: { ...process.env, LEGISTAR_API_TOKEN_FILE: tokenFile, LEGISTAR_API_TOKEN: "", COMMITTEE_RETRIEVED_AT: "2026-12-08T19:03:25Z" },
      encoding: "utf8",
    });

    assert.notEqual(run.status, 0, `the step must report failure, got status ${run.status}`);
    assert.match(run.stderr, /Legistar office-record requests failed \(403\); retaining the last reviewed committee graph/);
    for (const [rel, text] of Object.entries(before)) {
      assert.equal(readFileSync(path.join(dir, rel), "utf8"), text, `${rel} must be left as reviewed`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
