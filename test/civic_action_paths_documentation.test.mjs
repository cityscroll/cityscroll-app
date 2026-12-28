import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildActionPath } from "../site/action_path_v0.mjs";
import { buildCouncilHearingActionPath } from "../site/council_hearing_action_path.mjs";
import { projectCivicOutcomeTransition, projectRulemakingOutcomeSnapshot } from "../site/civic_outcome_transition.mjs";
import {
  AFTER_MANIFEST,
  BEFORE_MANIFEST,
  DOCUMENTATION_DOC,
  REQUIRED_AFTER_FIXTURES,
  REQUIRED_BEFORE_FIXTURES,
  VIEWPORTS,
  WAYS_CAPTURE,
  assertCivicActionPathsDocumentationReceipt,
  documentationFindings,
} from "../tools/lib/civic_action_paths_documentation.mjs";
import { buildCivicActionPathsDocumentationFromRepo } from "../tools/build_civic_action_paths_documentation.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/action_path_v0.json", import.meta.url), "utf8"));
const snapshot = JSON.parse(readFileSync(new URL("../site/data/meeting_outcomes_snapshot.json", import.meta.url), "utf8"));
const docs = readFileSync(new URL(`../${DOCUMENTATION_DOC}`, import.meta.url), "utf8");

function syntheticCaptureManifest(fixtureNames, observationsByFixture = {}) {
  const captures = [];
  for (const fixture of fixtureNames) {
    for (const viewport of VIEWPORTS) {
      captures.push({
        fixture,
        viewport: viewport.name,
        file: `synthetic/${fixture}-${viewport.name}.webp`,
        observations: observationsByFixture[fixture] || {},
      });
    }
  }
  return { captures };
}

function withSyntheticDocumentationRoot(run) {
  return withTempDirSync("civic-action-paths-docs", (dir) => {
    for (const entry of ["site", "worker", "ontology", "tools", "test"]) {
      symlinkSync(join(ROOT, entry), join(dir, entry));
    }
    mkdirSync(join(dir, "docs"), { recursive: true });
    symlinkSync(join(ROOT, DOCUMENTATION_DOC), join(dir, DOCUMENTATION_DOC));

    const beforeManifest = syntheticCaptureManifest(REQUIRED_BEFORE_FIXTURES);
    const afterManifest = syntheticCaptureManifest(REQUIRED_AFTER_FIXTURES, {
      strict_matter_join: { follow_cta: true, calendar_creates_watch: false },
      unmatched_hearing: { follow_cta: false },
      cb_source_backed: { attend: true },
      cb_unknown: { apply_now: false },
    });
    const waysCapture = {
      captures: [
        { fixture: "cb_source_backed", viewport: "desktop" },
        { fixture: "cb_unknown", viewport: "desktop" },
      ],
    };

    for (const [rel, payload] of [
      [BEFORE_MANIFEST, beforeManifest],
      [AFTER_MANIFEST, afterManifest],
      [WAYS_CAPTURE, waysCapture],
    ]) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`);
    }
    return run({ dir, beforeManifest, afterManifest });
  });
}

function meeting(requestId, outcome) {
  return {
    source_system: "city_record",
    meeting_id: `meeting:city_record:${requestId}`,
    request_id: requestId,
    event_date: "2026-07-22T11:00:00-04:00",
    meeting_outcome: outcome,
  };
}

test("documentation receipt builder validates retained docs and synthetic capture manifests", () => {
  withSyntheticDocumentationRoot(({ dir }) => {
    const rebuilt = buildCivicActionPathsDocumentationFromRepo(dir);
    assertCivicActionPathsDocumentationReceipt(rebuilt, dir);
    assert.equal(documentationFindings(dir).length, 0);
    assert.equal(rebuilt.derived_projection, true);
    assert.equal(rebuilt.semantic_graph_noun, false);
    assert.equal(rebuilt.canaries.dot_bicycle_racks.t3_effective, "2026-08-13");
  });
});

test("Action Path remains a derived projection with no semantic graph noun", () => {
  assert.match(docs, /derived product projection/);
  assert.match(docs, /not a universal graph noun/);
});

test("DOT T1/T2/T3 stay on one rulemaking and never claim a comment caused the change", () => {
  const snapshots = Object.values(fixtures.dot_bicycle_racks).map(buildActionPath);
  assert.deepEqual(snapshots.map((path) => path.continuation.subject_ref), [
    "rulemaking:dot:bicycle-owned-racks",
    "rulemaking:dot:bicycle-owned-racks",
    "rulemaking:dot:bicycle-owned-racks",
  ]);
  assert.doesNotMatch(docs, /because you commented|your comment caused|follow all DOT rules|follow all DOT hearings/i);
  const t1 = projectRulemakingOutcomeSnapshot({
    rulemaking_subject_ref: "rulemaking:dot:bicycle-owned-racks",
    request_id: "20260317026",
    events: [{ event_type: "public_hearing", valid_at: "2026-04-24", status: "occurred" }],
  }, { asOf: "2026-04-01" });
  const t2 = projectRulemakingOutcomeSnapshot({
    rulemaking_subject_ref: "rulemaking:dot:bicycle-owned-racks",
    request_id: "20260706041",
    events: [
      { event_type: "public_hearing", valid_at: "2026-04-24", status: "occurred" },
      { event_type: "adoption", valid_at: "2026-07-14", status: "occurred" },
    ],
  }, { asOf: "2026-07-20" });
  const adopted = projectCivicOutcomeTransition({
    subject_ref: "rulemaking:dot:bicycle-owned-racks",
    previous: t1,
    current: t2,
  });
  assert.equal(adopted.subject_ref, "rulemaking:dot:bicycle-owned-racks");
  assert.doesNotMatch(JSON.stringify(adopted), /caused|resident|user commented/i);
});

test("Council hearing continuation, no-action unmatched, and later laid-over state remain source-backed", () => {
  const single = buildCouncilHearingActionPath(meeting("20260707022", snapshot.by_notice["20260707022"]));
  assert.equal(single.continuation.subject_ref, "matter:79200");
  assert.equal(snapshot.by_notice["20260707022"].matters[0].outcome, "Laid Over by Subcommittee");
  const unmatched = buildCouncilHearingActionPath(meeting("20260728026", snapshot.by_notice["20260728026"]));
  assert.equal(unmatched.continuation, null);
});

test("before and after capture schema checks both viewports and rejects forbidden claims", () => {
  assert.deepEqual(VIEWPORTS.map((row) => row.width).sort((a, b) => a - b), [390, 1440]);
  for (const fixture of REQUIRED_BEFORE_FIXTURES) {
    assert.ok(fixture);
  }
  withSyntheticDocumentationRoot(({ dir, afterManifest }) => {
    const afterKeys = new Set(afterManifest.captures.map((row) => `${row.fixture}:${row.viewport}`));
    for (const fixture of REQUIRED_AFTER_FIXTURES) {
      for (const viewport of VIEWPORTS) {
        assert.equal(afterKeys.has(`${fixture}:${viewport.name}`), true, `${fixture} ${viewport.name}`);
      }
    }
    const broken = structuredClone(afterManifest);
    broken.captures.find((row) => row.fixture === "cb_unknown").observations.apply_now = true;
    writeFileSync(join(dir, AFTER_MANIFEST), `${JSON.stringify(broken, null, 2)}\n`);
    const findings = documentationFindings(dir).map((row) => row.message);
    assert.ok(findings.some((message) => /negative board must not fabricate Apply now/.test(message)));
  });
});
