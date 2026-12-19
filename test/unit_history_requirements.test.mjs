import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { readHistoricalBlob } from "../ops/unit_history/git_history.mjs";
import { prefetchFetchArgs, prefetchObjectSet } from "../ops/unit_history/prefetch.mjs";
import {
  REQUIREMENTS_RELATIVE,
  assertHistoryRequirementsForTest,
  loadHistoryRequirements,
  resolveHistoryRequirements,
} from "../ops/unit_history/requirements.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function fixtureRepository(t) {
  const root = mkdtempSync(join(tmpdir(), "unit-history-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/note.md"), "# Fixture\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  return { root, git };
}

test("the shared manifest records the history-dependent tests and their requirements", () => {
  const document = loadHistoryRequirements(ROOT);
  assert.equal(document.schema, "cityscroll.unit_history_requirements.v1");
  assert.ok(existsSync(join(ROOT, REQUIREMENTS_RELATIVE)));
  const ids = document.entries.map((entry) => entry.id);
  for (const id of [
    "governance-evidence-placement",
    "governance-cutover-receipt",
    "architecture-watermark-history",
    "existing-connections-baseline",
    "near-you-pinned-snapshots",
    "engine-contract-base",
    "compute-policy-base-diff",
    "test-clock-audit-base-diff",
    "stale-repo-name-allowlist",
  ]) {
    assert.ok(ids.includes(id), id);
  }
  for (const entry of document.entries) {
    for (const relative of entry.tests) assert.ok(existsSync(join(ROOT, relative)), `${entry.id}: ${relative}`);
  }
  const staticSelection = resolveHistoryRequirements({ root: ROOT, family: "static-standards", shard: 1, shardCount: 1 });
  assert.deepEqual([...staticSelection.selectedEntries].sort(), ["stale-repo-name-allowlist", "test-clock-audit-base-diff"]);
});

test("a missing historical blob fails clearly with the commit and path", (t) => {
  const { root, git } = fixtureRepository(t);
  const commit = git("rev-parse", "HEAD");
  const blob = git("rev-parse", "HEAD:docs/note.md");
  rmSync(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  assert.throws(
    () => readHistoricalBlob({ root, revision: commit, path: "docs/note.md" }),
    (error) => {
      assert.equal(error.code, "HISTORY_OBJECT_MISSING");
      assert.match(error.message, new RegExp(commit));
      assert.match(error.message, /docs\/note\.md/);
      assert.match(error.message, new RegExp(blob));
      return true;
    },
  );
});

test("a test preflight checks local object presence without fetching", (t) => {
  const { root, git } = fixtureRepository(t);
  const commit = git("rev-parse", "HEAD");
  const blob = git("rev-parse", "HEAD:docs/note.md");
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(join(root, "ops/unit_history"), { recursive: true });
  writeFileSync(join(root, "test/example.test.mjs"), "// fixture test\n");
  writeFileSync(join(root, "ops/unit_history/requirements.json"), JSON.stringify({
    schema: "cityscroll.unit_history_requirements.v1",
    entries: [{
      id: "fixture-history",
      tests: ["test/example.test.mjs"],
      requirements: [{ kind: "blob", revision: commit, path: "docs/note.md", oid: blob }],
    }],
  }));
  const testUrl = pathToFileURL(join(root, "test/example.test.mjs")).href;
  const present = assertHistoryRequirementsForTest(testUrl, { root });
  assert.deepEqual(present, { entries: ["fixture-history"], required: 1 });
  rmSync(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  assert.throws(
    () => assertHistoryRequirementsForTest(testUrl, { root }),
    (error) => {
      assert.equal(error.code, "HISTORY_OBJECT_MISSING");
      assert.match(error.message, new RegExp(commit));
      assert.match(error.message, /docs\/note\.md/);
      assert.match(error.message, /prefetch\.mjs/);
      return true;
    },
  );
});

test("prefetch disables history negotiation so reachable historical blobs are requested", () => {
  const args = prefetchFetchArgs({ root: ROOT, remote: "origin", timeoutMs: 45_000 });
  const noopIndex = args.indexOf("fetch.negotiationAlgorithm=noop");
  assert.ok(noopIndex > 0);
  assert.equal(args[noopIndex - 1], "-c");
  assert.ok(noopIndex < args.indexOf("fetch"));
});

test("prefetch retries a transient fetch failure and succeeds", () => {
  const oid = "a".repeat(40);
  const object = { oid, revision: "1".repeat(40), path: "docs/example.md" };
  let calls = 0;
  let fetched = false;
  const summary = prefetchObjectSet({
    root: ROOT,
    objects: [object],
    attempts: 3,
    attemptTimeoutMs: 1000,
    totalTimeoutMs: 5000,
    listLocal: () => new Set(fetched ? [oid] : []),
    runFetch: () => {
      calls += 1;
      if (calls === 1) return { status: 128, stderr: "remote: transient TLS reset" };
      fetched = true;
      return { status: 0, stderr: "" };
    },
  });
  assert.equal(calls, 2);
  assert.equal(summary.attempts, 2);
  assert.equal(summary.fetched, 1);
});

test("prefetch fails clearly after the attempt bound", () => {
  let calls = 0;
  const oid = "b".repeat(40);
  assert.throws(
    () => prefetchObjectSet({
      root: ROOT,
      objects: [{ oid, revision: "2".repeat(40), path: "docs/other.md" }],
      attempts: 2,
      attemptTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      listLocal: () => new Set(),
      runFetch: () => {
        calls += 1;
        return {
          status: null,
          signal: "SIGKILL",
          error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
        };
      },
    }),
    (error) => {
      assert.match(error.message, /unit history prefetch failed after 2 attempt\(s\)/);
      assert.match(error.message, /timed out/);
      assert.match(error.message, new RegExp("2".repeat(40)));
      assert.match(error.message, /docs\/other\.md/);
      return true;
    },
  );
  assert.equal(calls, 2);
});

test("prefetch enforces the total timeout bound before starting another attempt", () => {
  let calls = 0;
  const readings = [0, 100];
  let index = 0;
  const now = () => readings[Math.min(index++, readings.length - 1)];
  assert.throws(
    () => prefetchObjectSet({
      root: ROOT,
      objects: [{ oid: "c".repeat(40), revision: "3".repeat(40), path: "docs/third.md" }],
      attempts: 3,
      attemptTimeoutMs: 1000,
      totalTimeoutMs: 50,
      now,
      listLocal: () => new Set(),
      runFetch: () => {
        calls += 1;
        return { status: 0, stderr: "" };
      },
    }),
    (error) => {
      assert.match(error.message, /total timeout of 50ms exceeded/);
      assert.match(error.message, new RegExp("3".repeat(40)));
      assert.match(error.message, /docs\/third\.md/);
      return true;
    },
  );
  assert.equal(calls, 0);
});
