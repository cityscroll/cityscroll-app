import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  isQualifyingUnattendedPublicationReceipt,
  readPublicationCycleReceipt,
} from "../tools/desk_health_publication_cycle.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const OBSERVATION_AT = "2026-12-28T10:20:00.000Z";
const PUBLICATION_AT = "2026-12-28T10:25:00.000Z";

function runCycleTool(args) {
  return spawnSync(process.execPath, [join(ROOT, "tools/desk_health_publication_cycle.mjs"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function collectedReceipt(root) {
  const graphPath = join(root, "graph.json");
  const receiptPath = join(root, "receipt.json");
  writeFileSync(graphPath, `${JSON.stringify({ sources_hash: "rev-retired" }, null, 2)}\n`);
  const collected = runCycleTool([
    "--from-graph", graphPath, "--write", receiptPath, "--run-id", "52382305981",
    "--result", "succeeded", "--event", "schedule", "--now", OBSERVATION_AT,
    "--monitor-at", OBSERVATION_AT, "--observation-at", OBSERVATION_AT,
  ]);
  assert.equal(collected.status, 0, collected.stderr);
  return receiptPath;
}

// The Worker's scheduler heartbeat route was retired with the watchdog that read
// it and answers 410. A scheduled publication with no heartbeat receiver stamps
// its Desk publication clock as published, rather than failing the deploy or
// claiming a heartbeat was accepted.
test("a publication stamped with the heartbeat retired qualifies without any heartbeat write", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-heartbeat-retired-"));
  try {
    const receiptPath = collectedReceipt(root);
    const stamped = runCycleTool([
      "--write", receiptPath, "--stamp-publication", "--heartbeat-retired",
      "--publication-at", PUBLICATION_AT, "--now", PUBLICATION_AT,
      "--event", "schedule", "--run-id", "52382305981",
    ]);
    assert.equal(stamped.status, 0, stamped.stderr);
    const after = readPublicationCycleReceipt(receiptPath);
    assert.equal(after.clocks.last_successful_desk_publication.at, PUBLICATION_AT);
    assert.equal(after.failing_stage, null);
    assert.equal(isQualifyingUnattendedPublicationReceipt(after), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rejected heartbeat still fails the stamp even when the heartbeat is marked retired", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-heartbeat-retired-"));
  try {
    const receiptPath = collectedReceipt(root);
    const stamped = runCycleTool([
      "--write", receiptPath, "--stamp-publication", "--heartbeat-retired", "--heartbeat-rejected",
      "--publication-at", PUBLICATION_AT, "--now", PUBLICATION_AT,
      "--event", "schedule", "--run-id", "52382305981",
    ]);
    assert.equal(stamped.status, 0, stamped.stderr);
    const after = readPublicationCycleReceipt(receiptPath);
    assert.equal(after.clocks.last_successful_desk_publication.at, null);
    assert.equal(isQualifyingUnattendedPublicationReceipt(after), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Pages deploy no longer writes to the retired scheduler heartbeat route", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-cloudflare-pages.yml"), "utf8");
  assert.doesNotMatch(workflow, /admin\/reliability\/scheduler/);
  assert.doesNotMatch(workflow, /Record Desk publication heartbeat/);
  assert.doesNotMatch(workflow, /--heartbeat-accepted/);
  assert.match(workflow, /--heartbeat-retired/);
});
