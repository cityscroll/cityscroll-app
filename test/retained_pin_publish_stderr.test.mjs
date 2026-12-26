// A retained pin upload the publisher refuses keeps the prior release. The
// publisher's stderr names why; the receipt and the warehouse data pull
// request output must carry that reason instead of a bare upload_failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { failureLines } from "../tools/lib/retained_pin_failure_summary.mjs";
import {
  PUBLISH_STDERR_TAIL_CHARS,
  publishFailure,
  runPinnedInputGatedPropose,
  runRetainedPinProposeReportingFailures,
} from "../tools/refresh_retained_pin_generations.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PIN = "ops/first-class-refresh/org-entity-geo-release-pin.json";
const REL = "site/data/district_activity.json";
const OBSERVED = "2026-12-16T21:22:06.498Z";
const REFUSAL = "Error: active release of district-activity changed during acquisition";
const PUBLISHER_STDERR = `${REFUSAL}\n    at publishDatasetRelease (tools/publish_data_release.mjs:440:11)\n    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)\n`;

function fixture(work) {
  const fresh = JSON.stringify({ built_at: OBSERVED, districts: [{ id: "101" }] });
  mkdirSync(join(work, "site/data"), { recursive: true });
  mkdirSync(join(work, "ops/first-class-refresh"), { recursive: true });
  writeFileSync(join(work, REL), fresh);
  const pin = {
    schema: "cityscroll.org_entity_geo_release_pin.v1",
    datasets: [{
      dataset_id: "district-activity",
      release_id: "20261217T010138Z-17b10a9af69c",
      files: [{ path: REL, sha256: "0".repeat(64), bytes: 1 }],
    }],
  };
  const text = `${JSON.stringify(pin, null, 2)}\n`;
  writeFileSync(join(work, PIN), text);
  return text;
}

function propose(work, spawn, extra = {}) {
  const logged = [];
  const decision = runRetainedPinProposeReportingFailures({
    sourceRoot: work,
    worktree: work,
    datasets: [{ artifact_id: "district-activity", dataset_id: "district-activity", pin: PIN, path: REL }],
    companions: [],
    vintages: { "district-activity": OBSERVED },
    env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
    receiptPath: join(work, ".artifacts/warehouse-district-activity-pin.json"),
    log: (line) => logged.push(line),
    spawn,
    ...extra,
  });
  return { decision, logged };
}

test("a refused upload keeps the publisher's stderr in the receipt and on stderr", () => {
  withTempDirSync("retained-pin-stderr", (work) => {
    const pinText = fixture(work);
    const { decision, logged } = propose(work, () => ({ status: 1, stdout: "", stderr: PUBLISHER_STDERR }));
    assert.equal(decision.status, "gap");
    assert.deepEqual(decision.gaps, [{ dataset_id: "district-activity", reason: "upload_failure" }]);
    assert.equal(decision.publication_failures.length, 1);
    const [failure] = decision.publication_failures;
    assert.equal(failure.dataset_id, "district-activity");
    assert.equal(failure.exit_status, 1);
    assert.match(failure.stderr_tail, /active release of district-activity changed during acquisition/);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^publish district-activity failed:\n/);
    assert.match(logged[0], /changed during acquisition/);
    const receipt = JSON.parse(readFileSync(join(work, ".artifacts/warehouse-district-activity-pin.json"), "utf8"));
    assert.deepEqual(receipt.publication_failures, decision.publication_failures);
    assert.deepEqual(failureLines(receipt), [`district-activity: ${REFUSAL}`]);
    // The prior release stays pinned.
    assert.equal(readFileSync(join(work, PIN), "utf8"), pinText);
  });
});

test("a missing store, a killed publisher, and an unreadable receipt each name their cause", () => {
  withTempDirSync("retained-pin-stderr-causes", (work) => {
    fixture(work);
    const noStore = propose(work, () => assert.fail("no publisher call without a store"), { env: {} });
    assert.equal(noStore.decision.publication_failures[0].error, "CITYSCROLL_R2_PUBLISH_BUCKET is not set");
    assert.match(noStore.logged[0], /CITYSCROLL_R2_PUBLISH_BUCKET is not set/);

    const killed = propose(work, () => ({ status: null, signal: "SIGKILL", stderr: "" }));
    assert.equal(killed.decision.publication_failures[0].signal, "SIGKILL");
    assert.deepEqual(failureLines(killed.decision), ["district-activity: killed by SIGKILL"]);

    const silent = propose(work, () => ({ status: 0, stderr: "warning: slow store\n" }));
    assert.equal(silent.decision.gaps[0].reason, "upload_failure");
    assert.match(silent.decision.publication_failures[0].error, /^publisher receipt unreadable: /);
    assert.equal(silent.decision.publication_failures[0].stderr_tail, "warning: slow store");
  });
});

test("only the tail of a long publisher stderr is kept", () => {
  const long = `${"x".repeat(PUBLISH_STDERR_TAIL_CHARS * 2)}\n${REFUSAL}\n`;
  const failure = publishFailure("district-activity", { status: 1, stderr: long });
  assert.equal(failure.stderr_tail.length, PUBLISH_STDERR_TAIL_CHARS);
  assert.ok(failure.stderr_tail.endsWith(REFUSAL));
});

test("a derived lookup refused for drifted pinned inputs says so in the receipt", () => {
  withTempDirSync("retained-pin-stderr-gated", (work) => {
    const datasetId = "agency-constellation-lookup";
    const rel = "site/data/agency_constellation_lookup.json";
    mkdirSync(join(work, "site/data"), { recursive: true });
    mkdirSync(join(work, "ops/first-class-refresh"), { recursive: true });
    writeFileSync(join(work, rel), "{}");
    // The pin names no row for the lookup's pinned inputs, so they drift.
    writeFileSync(join(work, PIN), `${JSON.stringify({
      datasets: [{ dataset_id: datasetId, release_id: "prior", files: [{ path: rel, sha256: "0".repeat(64), bytes: 1 }] }],
    }, null, 2)}\n`);
    const decision = runPinnedInputGatedPropose({
      sourceRoot: work,
      worktree: work,
      datasets: [{ artifact_id: datasetId, dataset_id: datasetId, pin: PIN, path: rel }],
      companions: [],
      vintages: { [datasetId]: OBSERVED },
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      log: () => {},
      spawn: () => assert.fail("a refused lookup never reaches the publisher"),
    });
    assert.deepEqual(decision.gaps, [{ dataset_id: datasetId, reason: "unpinned_input" }]);
    assert.match(decision.publication_failures[0].stderr_tail, /^skipping agency-constellation-lookup: pinned inputs drifted \(/);
  });
});

test("the warehouse data pull request repeats each recorded publisher failure", () => {
  withTempDirSync("retained-pin-stderr-shell", (work) => {
    const script = readFileSync(join(ROOT, "ops/dagster/warehouse-data-pr.sh"), "utf8");
    const fn = script.match(/^retained_pin_failures\(\) \{\n[\s\S]*?^\}\n/m);
    assert.ok(fn, "retained_pin_failures is defined");
    // Both retained pin steps report through it before their refusal.
    assert.match(script, /retained_pin_failures "\$district_activity_receipt"\n/);
    assert.match(script, /retained_pin_failures "\$retained_receipt"\n/);
    const receipt = join(work, "receipt.json");
    writeFileSync(receipt, JSON.stringify({
      status: "gap",
      gaps: [{ dataset_id: "district-activity", reason: "upload_failure" }],
      publication_failures: [{ dataset_id: "district-activity", exit_status: 1, stderr_tail: PUBLISHER_STDERR }],
    }));
    const run = (target) => spawnSync("bash", ["-c", `set -euo pipefail\nnode=${JSON.stringify(process.execPath)}\n${fn[0]}retained_pin_failures ${JSON.stringify(target)}\necho after`], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const reported = run(receipt);
    assert.equal(reported.status, 0, reported.stderr);
    assert.equal(reported.stdout, "after\n");
    assert.equal(reported.stderr, `Retained pin publication failed: district-activity: ${REFUSAL}\n`);
    // A missing receipt is reported, never fatal under set -e.
    const missing = run(join(work, "absent.json"));
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout, "after\n");
    assert.match(missing.stderr, /no readable retained pin receipt/);
  });
});

// A pinned release id is minted by the publisher from the release manifest
// digest. An id whose suffix is the file's own digest was written by hand and
// names no stored release, so the gated pin check and every upload that
// expected it were refused.
test("no committed pin row names a release id minted from a file digest", () => {
  const dir = join(ROOT, "ops/first-class-refresh");
  const minted = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith("-pin.json"))) {
    const pin = JSON.parse(readFileSync(join(dir, name), "utf8"));
    for (const row of pin.datasets || []) {
      const suffix = /^\d{8}T\d{6}Z-([a-f0-9]{12})$/.exec(row.release_id || "")?.[1];
      if (!suffix || row.files?.length !== 1) continue;
      if (row.files[0].sha256?.startsWith(suffix)) minted.push(`${name}:${row.dataset_id}:${row.release_id}`);
    }
  }
  assert.deepEqual(minted, []);
});
