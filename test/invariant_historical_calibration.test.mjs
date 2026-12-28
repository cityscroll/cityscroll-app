import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import test from "node:test";

import {
  CALIBRATION_CONTROLS,
  evaluateHomepageObservations,
  evaluatePreviewRun,
  loadCalibrationCases,
  runRefreshPreview,
} from "../tools/calibrate_invariant_replay.mjs";
import { validateInvariantCheckReceipt } from "../tools/validate_invariant_check.mjs";
import { nearYouRootSearchSelectsLegacy } from "../site/near_you_root_params.mjs";
import pagesEdge from "../site/_worker.js";

const ROOT = new URL("..", import.meta.url).pathname;
const REPLAY_PATH = "test/fixtures/invariant-calibration/replay.v1.json";
const GIT_BINDINGS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
];

function git(args) {
  const env = { ...process.env };
  for (const key of GIT_BINDINGS) delete env[key];
  const result = spawnSync("git", args, { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function replayFixture() {
  return JSON.parse(readFileSync(new URL(`../${REPLAY_PATH}`, import.meta.url), "utf8"));
}

function previewMeasurement(side) {
  return {
    exit_code: side.exit_code,
    spawns: side.spawns,
    stdout_schema: side.stdout_schema,
    due_count: side.due_count,
    worktree_clean: side.worktree_clean,
  };
}

test("retained historical replays are red before the fix and green after it", () => {
  const replay = replayFixture();
  const text = readFileSync(new URL(`../${REPLAY_PATH}`, import.meta.url), "utf8");
  assert.equal(replay.schema, "cityscroll.invariant_calibration.v1");
  assert.equal(replay.attribution, "also_covers");
  assert.deepEqual(replay.found_first, []);
  assert.doesNotMatch(text, /\/Users\/|\/Volumes\/|localhost|file:\/\/|register:/);
  assert.ok(replay.controls.length >= 2);

  const byId = new Map(replay.controls.map((control) => [control.control_id, control]));
  for (const declared of CALIBRATION_CONTROLS) {
    const control = byId.get(declared.control_id);
    assert.ok(control, declared.control_id);
    assert.equal(control.attribution, "also_covers");
    assert.equal(control.source_kind, "historical_replay");
    assert.equal(control.defect_id, declared.defect_id);
    assert.equal(control.layer, declared.layer);
    assert.equal(control.comparable, true);
    assert.equal(control.before.sha, declared.before_sha);
    assert.equal(control.after.sha, declared.after_sha);
    assert.equal(git(["rev-parse", `${control.after.sha}^`]), git(["rev-parse", `${control.before.sha}^{commit}`]));
    // A commit that is not in this branch's own history is only found by a clone
    // that can fetch it on demand. A complete clone of the base branch cannot.
    git(["merge-base", "--is-ancestor", control.after.sha, "HEAD"]);
    assert.equal(control.before.oracle_pass, false);
    assert.equal(control.after.oracle_pass, true);
    assert.equal(control.before.worktree_clean, true);
    assert.equal(control.after.worktree_clean, true);
    assert.ok(control.before.counterexample);
    assert.equal(control.after.counterexample, null);
    if (declared.kind === "refresh-preview") {
      const before = evaluatePreviewRun(previewMeasurement(control.before));
      const after = evaluatePreviewRun(previewMeasurement(control.after));
      assert.equal(before.pass, false);
      assert.deepEqual(before.counterexample, control.before.counterexample);
      assert.equal(after.pass, true);
      assert.equal(control.before.stdout_schema, "cityscroll.first_class_due_list.v1");
      assert.ok(control.before.due_count > 0);
      assert.equal(control.after.due_count, control.before.due_count);
      assert.deepEqual(control.before.spawns[0], [
        "node",
        "warehouse/scripts/checkbook_payment_population.mjs",
        "--refresh",
      ]);
    } else {
      const before = evaluateHomepageObservations(control.before.rows);
      const after = evaluateHomepageObservations(control.after.rows);
      assert.equal(before.pass, false);
      assert.deepEqual(before.counterexample, control.before.counterexample);
      assert.equal(after.pass, true);
    }
  }
});

test("the current tree still passes the same preview and homepage oracles", async () => {
  const started = performance.now();
  const cases = loadCalibrationCases(ROOT);
  const preview = runRefreshPreview(ROOT, cases);
  const verdict = evaluatePreviewRun(preview);
  assert.equal(verdict.pass, true, JSON.stringify(verdict.counterexample));
  assert.equal(preview.spawns.length, 0);

  assert.equal(nearYouRootSearchSelectsLegacy("?referrer=luma"), false);
  assert.equal(nearYouRootSearchSelectsLegacy("?lens=money"), true);

  const env = {
    ASSETS: {
      fetch(request) {
        const url = new URL(request.url);
        return new Response(`<html><title>asset</title><main data-asset="${url.pathname}">synthetic shell</main></html>`, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    },
  };
  const rows = [];
  for (const item of cases.homepage_requests) {
    const response = await pagesEdge.fetch(new Request(item.url, {
      method: "GET",
      headers: { Accept: "text/html" },
    }), env, {});
    const body = await response.text();
    rows.push({
      name: item.name,
      status: response.status,
      location: response.headers.get("location"),
      bytes: body.length,
      near_you_root: body.includes("data-near-you-root"),
      promoted_marker: body.includes("Follow what New York City is doing"),
    });
  }
  const homepage = evaluateHomepageObservations(rows);
  assert.equal(homepage.pass, true, JSON.stringify(homepage.counterexample));
  assert.ok(performance.now() - started < 30_000);
});

test("historical findings stay in also_covers on a valid invariant receipt", () => {
  const replay = replayFixture();
  const preview = replay.controls.find((control) => control.control_id === "pr-3579-preview-no-acquisition");
  const worker = replay.controls.find((control) => control.control_id === "pr-3458-tracking-query-homepage");
  const pages = replay.controls.find((control) => control.control_id === "pr-3461-pages-tracking-query");
  const tested = git(["rev-parse", "HEAD"]);
  const receipt = {
    schema: "cityscroll.invariant_check.v1",
    run_id: "historical-calibration-current",
    base_sha: git(["rev-parse", `${preview.before.sha}^{commit}`]),
    tested_sha: tested,
    change_key: "ccd2a6a27a895",
    eligible: true,
    no_rule_reason: null,
    rules: [
      {
        rule_id: "refresh.preview.no_acquisition",
        statement: "A --list-due preview, including one widened by --run-all, must not spawn a producer or write a receipt.",
        source_locator: "tools/first_class_refresh.mjs",
        conditions: ["synthetic --now 2026-01-15T00:00:00.000Z", "offline spawn trap"],
        method: "bounded_check",
        method_reason: "One fixed preview command was executed on the pre-fix parent and the merged commit.",
        tool: { name: "node:test", version: process.versions.node },
        coverage: {
          domain: "pre-fix parent and merged commit for pull request 3579",
          enumerated_cases: 2,
        },
        status: "passed",
        positive_controls: [{
          name: "current-list-due-run-all",
          outcome: "passed",
          trace: "Current preview emitted a due list and spawned nothing.",
        }],
        break_controls: [{
          name: "pr-3579-pre-fix-ancestor",
          mutation: "Verified pre-fix ancestor, not a synthetic mutant. The preview printed the due list and then spawned a producer.",
          outcome: "failed_as_expected",
          exit_code: preview.before.exit_code,
          restored_rerun: "passed",
          worktree_clean: true,
        }],
        unknowns: [
          "The replay shows this historical defect. It does not measure new defects or live publisher freshness.",
        ],
        test_locator: {
          path: "test/invariant_historical_calibration.test.mjs",
          assertion: "retained historical replays are red before the fix and green after it",
        },
        found_first: [],
        also_covers: [{
          defect_id: preview.defect_id,
          summary: preview.summary,
          source_kind: "historical_replay",
        }],
      },
      {
        rule_id: "homepage.tracking_query.stays_home",
        statement: "A tracking-only or unrecognized root query stays off the legacy Near You document, while a recognized Near You parameter still selects it.",
        source_locator: "site/near_you_root_params.mjs",
        conditions: ["synthetic public-host GET requests", "no live publisher call"],
        method: "bounded_check",
        method_reason: "Six synthetic root queries were executed on the worker and Pages entry points at each parent and merge.",
        tool: { name: "node:test", version: process.versions.node },
        coverage: {
          domain: "six synthetic root queries on two historical entry points",
          enumerated_cases: 24,
        },
        status: "passed",
        positive_controls: [{
          name: "recognized-parameter-still-selects-legacy",
          outcome: "passed",
          trace: "lens=money selected the legacy document on both fixed commits.",
        }],
        break_controls: [{
          name: "pr-3458-pre-fix-ancestor",
          mutation: "Verified pre-fix ancestor, not a synthetic mutant. ?referrer=luma rendered the legacy Near You document. The probe process exited 0 and the oracle failed.",
          outcome: "failed_as_expected",
          exit_code: 1,
          restored_rerun: "passed",
          worktree_clean: true,
        }],
        unknowns: [
          "Worker fetch used inert offline stubs for optin-token and @jimdc/sendcap. The homepage branch does not call them.",
          "Pull requests 3610, 3205, and 3549 were not substituted with mutants because 3579 and 3458/3461 were comparable.",
        ],
        test_locator: {
          path: "test/invariant_historical_calibration.test.mjs",
          assertion: "the current tree still passes the same preview and homepage oracles",
        },
        found_first: [],
        also_covers: [
          { defect_id: worker.defect_id, summary: worker.summary, source_kind: "historical_replay" },
          { defect_id: pages.defect_id, summary: pages.summary, source_kind: "historical_replay" },
        ],
      },
    ],
    timings: {
      elapsed_ms: 0,
      cpu_ms: null,
      ci_incremental_ms: null,
      exploration_ms: null,
      agent_usage: null,
    },
    reviewer: { status: "pending" },
  };
  const valid = validateInvariantCheckReceipt(receipt);
  assert.equal(valid.ok, true, valid.errors.join("\n"));

  receipt.rules[0].found_first = [{
    defect_id: preview.defect_id,
    summary: preview.summary,
    source_kind: "historical_replay",
    unmutated_repro: true,
  }];
  receipt.rules[0].also_covers = [];
  const rejected = validateInvariantCheckReceipt(receipt);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.some((error) => error.includes("historical_replay")));
});
