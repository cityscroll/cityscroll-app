import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolvePrimaryDocumentWritePlan } from "../tools/build_primary_documents.mjs";
import {
  assertTrackedWorkingTreeUnchanged,
  trackedWorkingTreePorcelain,
} from "./helpers/tracked_working_tree.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SHARED_MEETING = join(ROOT, "site/data/shared_meeting_read_model.json");
const PEOPLE_ORG = join(ROOT, "site/data/people_organizations_read_model.json");
const BROWSE_SHELL = join(ROOT, "site/browse/index.html");
const BUILDER = join(ROOT, "tools/build_primary_documents.mjs");

// These tests are about where the build writes, not how long it takes. The limit
// only ends a build that hangs: the build takes about 10 seconds alone, and has
// passed 120 seconds on a machine that was short of memory.
const HUNG_BUILD_MS = 600_000;

function assertBuildFinished(result) {
  if (result.error?.code === "ETIMEDOUT") {
    assert.fail(`the build was stopped after ${HUNG_BUILD_MS / 1000} seconds without finishing`);
  }
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isolatedGitEnv() {
  return {
    ...process.env,
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_COMMON_DIR: undefined,
  };
}

test("write plan preserves the pinned shared meeting model and the pinned people read model", () => {
  const plan = resolvePrimaryDocumentWritePlan(
    [
      [SHARED_MEETING, '{"schema":"probe"}\n'],
      [PEOPLE_ORG, '{"schema":"probe"}\n'],
      [BROWSE_SHELL, "<!doctype html>\n"],
    ],
    { preserveTracked: true },
  );
  assert.equal(plan[0].tracked, false);
  assert.equal(plan[0].releaseManaged, true);
  assert.equal(plan[0].preserve, true);
  assert.equal(plan[1].tracked, false);
  assert.equal(plan[1].releaseManaged, true);
  assert.equal(plan[1].preserve, true);
  assert.equal(plan[2].tracked, false);
  assert.equal(plan[2].preserve, false);
  assert.equal(plan[2].destinationPath, BROWSE_SHELL);
});

test("write plan remaps site outputs into an ignored output root", () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "cityscroll-primary-out-"));
  try {
    const plan = resolvePrimaryDocumentWritePlan(
      [[SHARED_MEETING, '{"schema":"probe"}\n']],
      { preserveTracked: true, outputRoot },
    );
    assert.equal(plan[0].preserve, false);
    assert.equal(
      plan[0].destinationPath,
      join(outputRoot, "data/shared_meeting_read_model.json"),
    );
  } finally {
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test("build_primary_documents --preserve-tracked leaves the pinned shared meeting model untouched", () => {
  const beforeHash = sha256(SHARED_MEETING);
  const beforePorcelain = trackedWorkingTreePorcelain(ROOT, {
    paths: ["site/data/shared_meeting_read_model.json"],
  });
  const result = spawnSync(process.execPath, [BUILDER, "--preserve-tracked"], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...isolatedGitEnv(),
      CROL_BUILD_DAY: process.env.CROL_BUILD_DAY || "2026-09-09",
    },
    timeout: HUNG_BUILD_MS,
  });
  assertBuildFinished(result);
  assert.match(result.stdout, /preserved release/);
  assert.match(result.stdout, /shared_meeting_read_model\.json/);
  assert.equal(sha256(SHARED_MEETING), beforeHash);
  assertTrackedWorkingTreeUnchanged(beforePorcelain, ROOT, {
    paths: ["site/data/shared_meeting_read_model.json"],
  });
});

test("build_primary_documents --output-root writes the shared meeting model only under the staging root", () => {
  const beforeHash = sha256(SHARED_MEETING);
  const outputRoot = mkdtempSync(join(tmpdir(), "cityscroll-primary-stage-"));
  try {
    const result = spawnSync(
      process.execPath,
      [BUILDER, "--output-root", outputRoot],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...isolatedGitEnv(),
          CROL_BUILD_DAY: process.env.CROL_BUILD_DAY || "2026-09-09",
        },
        timeout: HUNG_BUILD_MS,
      },
    );
    assertBuildFinished(result);
    assert.equal(sha256(SHARED_MEETING), beforeHash);
    const staged = join(outputRoot, "data/shared_meeting_read_model.json");
    const stagedBody = readFileSync(staged, "utf8");
    assert.match(stagedBody, /cityscroll\.shared_meeting_read_model\.v1/);
    assert.match(stagedBody, /"representation": "sharded"/);
    assert.match(stagedBody, /shared_meeting_read_model\/shard-/);
    const stagedShard = join(outputRoot, "data/shared_meeting_read_model/shard-000.json");
    assert.ok(existsSync(stagedShard), "staging root must receive the first meeting row shard");
    assert.ok(readFileSync(stagedShard, "utf8").length > 100);
    // When the committed model already matches the builder, staged bytes can equal
    // the tracked hash. Hermeticity is the unchanged tracked path above; prove the
    // staged write happened by size rather than requiring byte drift.
    assert.ok(stagedBody.length > 100);
  } finally {
    rmSync(outputRoot, { recursive: true, force: true });
  }
});
