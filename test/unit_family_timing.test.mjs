import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workflowPath = path.join(root, ".github/workflows/ci.yml");

function jobBlock(source, jobId) {
  const start = source.search(new RegExp(`^  ${jobId}:\\s*$`, "m"));
  assert.ok(start >= 0, `expected job ${jobId}`);
  const fromJob = source.slice(start);
  const next = fromJob.slice(1).search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return next === -1 ? fromJob : fromJob.slice(0, next + 1);
}

function aggregateScript(source) {
  const marker = "      - name: Report Unit family wall span\n";
  const start = source.indexOf(marker);
  assert.ok(start >= 0, "aggregate step missing");
  const rest = source.slice(start);
  const runAt = rest.indexOf("        run: |\n");
  assert.ok(runAt >= 0, "aggregate run block missing");
  const body = rest.slice(runAt + "        run: |\n".length);
  const lines = [];
  for (const line of body.split("\n")) {
    if (line.startsWith("          ")) lines.push(line.slice(10));
    else if (line.trim() === "") lines.push("");
    else break;
  }
  return `${lines.join("\n")}\n`;
}

test("ci.yml keeps partial-retry timing inside the existing unit and merge-group gates", () => {
  const ci = fs.readFileSync(workflowPath, "utf8");
  const trigger = ci.slice(ci.indexOf("\non:\n"), ci.indexOf("\nconcurrency:"));
  assert.match(trigger, /\n  pull_request:\n/);
  assert.match(trigger, /\n  merge_group:\n/);
  assert.match(trigger, /\n  workflow_dispatch:\n/);
  assert.match(trigger, /\n  schedule:\n/);
  assert.doesNotMatch(trigger, /\n  push:\n/);
  assert.doesNotMatch(trigger, /\n  workflow_call:\n/);
  assert.doesNotMatch(ci, /if-no-artifact-found:/);

  const unit = jobBlock(ci, "unit");
  const family = jobBlock(ci, "unit-family");
  const preflight = jobBlock(ci, "merge-group-preflight");
  assert.match(unit, /Changelog-only or docs-only/);
  assert.match(unit, /Focused homepage checks passed/);
  assert.match(unit, /Focused procurement-documents checks passed/);
  assert.match(unit, /needs\.changes\.outputs\.unit_full == 'true'/);
  assert.match(unit, /Fail when a Unit family fails or is missing[\s\S]*needs\.unit-family\.result != 'success'[\s\S]*exit 1/);
  assert.match(unit, /Fail when the merge-group preflight is not green[\s\S]*needs\.merge-group-preflight\.result != 'success'[\s\S]*exit 1/);
  assert.match(preflight, /github\.event_name == 'merge_group'/);
  assert.match(preflight, /github\.event_name != 'merge_group'/);
  assert.match(family, /timing_id: site-node-1[\s\S]*timing_id: site-node-4/);
  const selectorCheckout = family.slice(
    family.indexOf("- name: Fetch the Unit family timing selector"),
    family.indexOf("- name: Start Unit family timer"),
  );
  assert.match(selectorCheckout, /fetch-depth: 1/);
  assert.match(selectorCheckout, /tools\/unit_family_timing\.py/);
  assert.doesNotMatch(selectorCheckout, /fetch-depth: 0/);
  assert.match(unit, /pattern: unit-family-\*-timing-\$\{\{ github\.run_id \}\}-\*/);
  assert.doesNotMatch(unit, /pattern: unit-family-\*-timing-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.match(unit, /merge-multiple: false/);
  assert.match(aggregateScript(ci), /python3 tools\/unit_family_timing\.py aggregate/);
});

test("the aggregate workflow step reconciles the 7/1/0 retry fixture", () => {
  const script = aggregateScript(fs.readFileSync(workflowPath, "utf8"));
  const result = spawnSync(
    "python3",
    ["-m", "unittest", "discover", "-s", "test", "-p", "test_unit_family_timing.py", "-v"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(script, /--timings unit-family-timings/);
  assert.match(script, /--started unit-family-started/);
  assert.match(output, /test_partial_retry_pattern_selects_latest_without_collapsing_attempts/);
  assert.match(output, /test_legacy_attempt_pin_downloaded_seven_then_one_then_zero/);
  assert.match(output, /test_aggregate_step_from_the_workflow_selects_the_partial_retry/);
});
