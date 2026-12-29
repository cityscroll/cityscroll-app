import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  copyFileSync(path.join(fixtures, "committee_graph_lookup.json"), path.join(dir, GRAPH));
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
    console.error("asked " + new URL(url).pathname);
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
    const asked = run.stderr.match(/^asked .*$/gm);
    assert.equal(new Set(asked).size, asked.length, "a refusal is not asked a second time");
    for (const [rel, text] of Object.entries(before)) {
      assert.equal(readFileSync(path.join(dir, rel), "utf8"), text, `${rel} must be left as reviewed`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Drops one person's request until it has been asked `failures` times, and
// writes how often each person was asked when the step ends.
function droppingFetch(failures, countsFile) {
  return "data:text/javascript," + encodeURIComponent(`
    import { writeFileSync } from "node:fs";
    const asked = {};
    let dropped = null;
    globalThis.fetch = async (url) => {
      const id = new URL(url).pathname.split("/").at(-2);
      asked[id] = (asked[id] || 0) + 1;
      dropped ??= id;
      if (id === dropped && asked[id] <= ${failures}) throw new TypeError("fetch failed");
      return new Response("[]", { status: 200 });
    };
    process.on("exit", () => writeFileSync(${JSON.stringify(countsFile)}, JSON.stringify(asked)));`);
}

function runDropping(failures) {
  const dir = disposableRoot();
  try {
    const tokenFile = path.join(dir, "fixture-token");
    writeFileSync(tokenFile, "fixture-token\n");
    const countsFile = path.join(dir, "asked.json");
    const before = readFileSync(path.join(dir, GRAPH), "utf8");
    const run = spawnSync(process.execPath, ["--import", droppingFetch(failures, countsFile), path.join(dir, "tools/build_committee_graph.mjs")], {
      env: { ...process.env, LEGISTAR_API_TOKEN_FILE: tokenFile, LEGISTAR_API_TOKEN: "", COMMITTEE_RETRIEVED_AT: "2026-12-08T19:03:25Z" },
      encoding: "utf8",
    });
    return {
      run,
      asked: Object.values(JSON.parse(readFileSync(countsFile, "utf8"))),
      unchanged: readFileSync(path.join(dir, GRAPH), "utf8") === before,
      receipt: JSON.parse(readFileSync(path.join(dir, RECEIPT), "utf8")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("one dropped office-record request is asked again and the sample completes", () => {
  const { run, asked, receipt } = runDropping(1);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(receipt.sample_acquisition.complete, true);
  assert.equal(receipt.sample_acquisition.retrieved_at, "2026-12-08T19:03:25Z");
  assert.deepEqual([...new Set(asked)].sort(), [1, 2], "only the dropped request is repeated");
  assert.equal(asked.filter((count) => count === 2).length, 1);
});

test("a request that keeps failing stops after three tries and keeps the reviewed graph", () => {
  const { run, asked, unchanged } = runDropping(99);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /1 of \d+ Legistar office-record requests failed \(error\); retaining/);
  assert.equal(Math.max(...asked), 3);
  assert.equal(unchanged, true);
});
