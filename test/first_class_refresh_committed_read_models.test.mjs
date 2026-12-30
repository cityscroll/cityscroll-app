import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ROOT,
  advancedReleaseBlockers,
  coveredByPublishedPaths,
  publishedGitPathspecs,
  publishedPaths,
  r2GitRetiredPaths,
  readR2DatasetRegistry,
  readRegistry,
  registryBuilders,
  registryDrift,
  describeDrift,
  rebuildProcessExitCode,
  refreshedInputPaths,
  reproducibilityTestBuilders,
  retainedReleaseDecision,
  runRebuildSequence,
  runRebuildSequenceAsync,
  summarizeVerificationFailure,
  unpublishedRebuildOutputs,
  workflowGateBuilders,
  writeRebuildReceipt,
  verifiedPublication,
  verificationCommands,
  verificationEnv,
  verificationSpawnArgs,
  verifyFreshnessTests,
  hostedAdvanceableOutputs,
  prepareLikePullRequestCi,
  restoreTree,
  acquisitionDeferredRebuildInputs,
  workflowGateCommands,
  describeRetirementViolations,
  retiredDatasetReaders,
  trackedFiles,
  retiredDatasetsGatedOnTrackedCopy,
  describeGatedRetirementViolations,
  retiredPathViolations,
} from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import { meetingPublicationFindings, missingAttachmentProof, unboundRollCalls } from "../ops/first-class-refresh/guard-publication.mjs";

import { warehouseRebuildBlockers } from "../tools/first_class_refresh.mjs";
import { declaredInputPaths } from "../tools/data_source_graph.mjs";
import { GAP_TAXONOMY_PATH } from "../tools/depot.mjs";
import { HOLD_PINNED_OUTPUTS, pinnedReleasePaths } from "../tools/lib/gated_release_outputs.mjs";
import { resealAdvancedReleasePins } from "../tools/lib/refresh_publication.mjs";
import { INPUT_RECEIPT_PATH } from "../tools/lib/procurement_release_input.mjs";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = path.join(REPO_ROOT, ".github/workflows/first-class-refresh.yml");
const PR_SCRIPT = path.join(REPO_ROOT, "tools/open_first_class_refresh_pr.sh");
const DERIVED_MANIFEST = path.join(REPO_ROOT, "warehouse/derived_json_build_manifest.json");

test("the rebuild registry resolves against the repository it ships in", () => {
  assert.equal(ROOT, REPO_ROOT);
  const registry = readRegistry(REPO_ROOT);
  assert.equal(registry.gate_workflow, ".github/workflows/ci.yml");
  assert.equal(registry.gate_family, "static-standards");
  for (const step of registry.rebuild_sequence) {
    assert.ok(step.id, "every rebuild step needs an id");
    assert.ok(step.command?.length, `rebuild step ${step.id} needs a command`);
    assert.ok(existsSync(path.join(REPO_ROOT, step.command[0])), `missing tool for ${step.id}`);
    assert.ok(step.covers?.length, `rebuild step ${step.id} must say which gates it covers`);
  }
  for (const entry of registry.not_rebuilt) {
    assert.ok(existsSync(path.join(REPO_ROOT, entry.builder)), `missing builder ${entry.builder}`);
    assert.ok(entry.disposition, `${entry.builder} needs a disposition`);
    assert.ok(entry.reason && entry.reason.length > 20, `${entry.builder} needs a stated reason`);
  }
});

test("the workflow reader finds the check-mode gates it is pointed at", () => {
  const gates = workflowGateBuilders(REPO_ROOT);
  assert.ok(gates.length >= 14, `expected the static-standards family to declare many gates, saw ${gates.length}`);
  assert.ok(gates.includes("tools/build_keyword_search_index.mjs"));
  assert.ok(gates.includes("tools/build_agency_constellation_documents.mjs"));
  // Gates that belong to other unit families must not leak into the comparison.
  assert.ok(!gates.includes("tools/build_geocoder_address_index.mjs"));
  assert.ok(!gates.includes("tools/no_live_external_reads.mjs"));
});

test("the rebuild set covers every reproducibility test that reads refreshed inputs", () => {
  const registry = readRegistry(REPO_ROOT);
  const rebuilt = new Set(registry.rebuild_sequence.flatMap((step) => step.covers ?? []));
  const required = reproducibilityTestBuilders(REPO_ROOT);
  const refreshed = refreshedInputPaths(REPO_ROOT);
  assert.ok(refreshed.includes("site/data/upcoming_council_meetings.json"), "the refreshed dataset set includes Council meetings");
  assert.ok(refreshed.includes("site/data/people_domain_observations.json"), "the refreshed dataset set includes the roll-call people snapshot");
  assert.ok(required.includes("tools/build_council_committee_proceedings.mjs"), "the Council proceedings reproducibility test is discovered");
  assert.ok(required.includes("tools/build_land_authority_summary.mjs"), "the Land authority-summary reproducibility test is discovered");
  assert.ok(required.includes("tools/build_project_agency_vendor_evidence.mjs"), "the project-agency-vendor reproducibility test is discovered");
  // A builder whose own input is gone cannot run again; the registry says so.
  const retired = new Set(registry.not_rebuilt.filter((entry) => entry.disposition === "retired-input").map((entry) => entry.builder));
  const missing = required.filter((builder) => !rebuilt.has(builder) && !retired.has(builder));
  assert.deepEqual(missing, [], "a reproducibility test reads refreshed inputs but its builder is absent from the refresh rebuild set");

  // Positive control: dropping a discovered builder from the registry must be reported.
  const stripped = {
    ...registry,
    rebuild_sequence: registry.rebuild_sequence.filter((step) => step.id !== "council-committee-proceedings"),
  };
  assert.ok(
    registryDrift(REPO_ROOT, stripped).unaccountedGates.includes("tools/build_council_committee_proceedings.mjs"),
    "removing the Council proceedings step must surface as drift",
  );
});

test("every committed-freshness gate is accounted for by the refresh", () => {
  // This is the drift guard. A new "Committed … freshness" step in the
  // static-standards family fails here until the refresh either rebuilds its
  // read model or records why it cannot.
  const drift = registryDrift(REPO_ROOT);
  assert.deepEqual(describeDrift(drift), []);
});

test("no builder is accounted for twice", () => {
  const builders = registryBuilders(readRegistry(REPO_ROOT));
  assert.equal(new Set(builders).size, builders.length);
});

test("verification reads the tree after pinned outputs and rebuild inputs are restored", () => {
  const source = readFileSync(path.join(REPO_ROOT, "ops/first-class-refresh/rebuild-committed-read-models.mjs"), "utf8");
  const pr = readFileSync(path.join(REPO_ROOT, "tools/open_first_class_refresh_pr.sh"), "utf8");
  const restoreOutputs = source.indexOf("restorePinnedReleaseBytes");
  const restoreInputs = source.indexOf("noteRestoredInputs()");
  const verify = source.indexOf("const verification = verifyFreshnessTests");
  assert.ok(restoreOutputs > 0 && restoreInputs > 0 && verify > restoreOutputs && verify > restoreInputs);
  assert.match(source, /CITYSCROLL_HOLD_PINNED_OUTPUTS|HOLD_PINNED_OUTPUTS/);
  assert.match(pr, /deferred_rebuild_inputs/);
  assert.match(pr, /withheld rebuild input/);
});

test("an undeclared advance of a pinned release output blocks publication", () => {
  const registry = readRegistry(REPO_ROOT);
  // Outputs a rebuild step explicitly declares it keeps (the roll-call votes
  // lookup, the rebuilt matter lookup) are expected to advance and are
  // repinned through the release flow, so they never block publication.
  assert.deepEqual(advancedReleaseBlockers(registry, ["site/data/person_votes_lookup.json"]), []);
  assert.deepEqual(advancedReleaseBlockers(registry, []), []);
  assert.deepEqual(advancedReleaseBlockers(registry, null), []);
  // A pinned output with no declaring step — the agency constellation lookup
  // is rebuilt by the derived-JSON boundary — cannot travel with a Git-only
  // publication: pull request checks hydrate the pinned release and re-derive
  // the artifact from those bytes, so an advanced tree fails its own gates.
  assert.deepEqual(
    advancedReleaseBlockers(registry, ["site/data/person_votes_lookup.json", "site/data/agency_constellation_lookup.json"]),
    ["site/data/agency_constellation_lookup.json"],
  );
  // Every derived release output the boundary can advance must be named as a
  // blocker when it is not declared: no silent publication ahead of the pins.
  const undeclared = ["site/data/agency_constellation_lookup.json", "site/data/district_activity.json"];
  assert.deepEqual(advancedReleaseBlockers(registry, undeclared), [...undeclared].sort());
});

test("the derived JSON boundary really does build the gates it is credited with", () => {
  const registry = readRegistry(REPO_ROOT);
  const boundary = registry.rebuild_sequence.find((step) => step.id === "derived-json-build-boundary");
  assert.ok(boundary, "the boundary step is the refresh's ordered rebuild for derived JSON");
  const manifest = JSON.parse(readFileSync(DERIVED_MANIFEST, "utf8"));
  const generators = new Set(manifest.generated_families.map((family) => family.generator));
  for (const builder of boundary.covers) {
    assert.ok(generators.has(builder), `${builder} is credited to the boundary but is not a declared family`);
  }
});

test("community board activity lookup rebuilds with the derived JSON boundary", () => {
  // Near You's A5 census rebuilds the lookup from meeting-index and board
  // land/budget/resolution inputs. When those inputs rematerialize during
  // first-class refresh without rebuilding the lookup, the committed artifact
  // drifts and site-node verification fails closed. Credit the builder to the
  // derived JSON boundary so every refresh rematerializes it before verification.
  const registry = readRegistry(REPO_ROOT);
  const boundary = registry.rebuild_sequence.find((step) => step.id === "derived-json-build-boundary");
  assert.ok(boundary?.covers?.includes("tools/build_community_board_activity_lookup.mjs"));
  const manifest = JSON.parse(readFileSync(DERIVED_MANIFEST, "utf8"));
  const family = manifest.generated_families.find((row) => row.id === "community-board-activity-lookup");
  assert.equal(family?.generator, "tools/build_community_board_activity_lookup.mjs");
  assert.deepEqual(family?.output_paths, ["site/data/community_board_activity_lookup.json"]);
  const constellation = manifest.generated_families.findIndex((row) => row.id === "community-board-constellation");
  const activity = manifest.generated_families.findIndex((row) => row.id === "community-board-activity-lookup");
  assert.ok(constellation >= 0 && activity === constellation + 1, "activity lookup follows constellation in the derived order");
});

test("Near You CI and Worker builds derive board activity after restoring both source releases", () => {
  for (const [file, jobs] of [
    ["ci.yml", ["unit-family", "browser-journeys-pr"]],
    ["deploy-worker.yml", ["stage", "deploy"]],
  ]) {
    const filename = path.join(REPO_ROOT, ".github/workflows", file);
    const [workflow] = parseWorkflowText(readFileSync(filename, "utf8"), { filename });
    for (const job of jobs) {
      const { steps } = workflow.jobs[job];
      const build = steps.findIndex((step) => step.run?.trim() === "node tools/build_community_board_activity_lookup.mjs");
      for (const release of ["lookup-tail", "meetings"]) {
        const restore = steps.findIndex((step) => step.uses === `./.github/actions/ensure-${release}-release`);
        assert.ok(restore >= 0 && build > restore, `${file} ${job} needs ${release} before board activity`);
      }
      if (job === "unit-family") assert.equal(steps[build].if, "matrix.family != 'contract'");
    }
  }
});

test("both halves of the refresh run the rebuild", () => {
  // The hosted workflow refreshes everything a runner can reach; the
  // warehouse-held script refreshes the rest. Neither may commit inputs without
  // their read models.
  const workflow = readFileSync(WORKFLOW, "utf8");
  assert.match(workflow, /rebuild-committed-read-models\.mjs/);
  const rebuildAt = workflow.indexOf("rebuild-committed-read-models.mjs");
  const publishAt = workflow.indexOf("open_first_class_refresh_pr.sh");
  assert.ok(rebuildAt > 0 && publishAt > rebuildAt, "the rebuild must run before the pull request is opened");

});

test("the staffing-exams first-class artifact's rebuild steps are registered and ordered", () => {
  // tools/build_staffing_exams.mjs had no rebuild_sequence step at all, so
  // neither refresh path ever reran it: the refreshed open-competitive and
  // OASys snapshots committed cleanly while the served staffing artifact
  // derived from them went stale. list_depth_closed_exams.json's own
  // freshness gate (list-depth-closed-exams, this file's sibling step) must
  // run first or build_staffing_exams.mjs fails closed before it can rebuild
  // anything. Both runs through "both halves of the refresh run the rebuild"
  // above, but that test only proves the generic rebuild call exists and is
  // ordered before publication; it stays green even if these two specific
  // steps are removed from the registry, which is exactly the regression
  // this test exists to catch.
  const registry = readRegistry(REPO_ROOT);
  const byId = new Map(registry.rebuild_sequence.map((step, index) => [step.id, { step, index }]));
  const listDepth = byId.get("list-depth-closed-exams");
  const staffing = byId.get("staffing-exams");
  assert.ok(listDepth, "committed-read-models.json must register a list-depth-closed-exams step");
  assert.ok(staffing, "committed-read-models.json must register a staffing-exams step");
  assert.deepEqual(listDepth.step.command, ["tools/rebuild_list_depth_closed_exams.mjs"]);
  assert.deepEqual(staffing.step.command, ["tools/build_staffing_exams.mjs"]);
  assert.ok(
    listDepth.index < staffing.index,
    "list-depth-closed-exams must run before staffing-exams in the rebuild sequence",
  );
  assert.ok(
    (staffing.step.after || []).includes("list-depth-closed-exams"),
    "staffing-exams must declare list-depth-closed-exams as a dependency, not just happen to run after it",
  );
  const contracts = JSON.parse(readFileSync(path.join(REPO_ROOT, "site/data/source_contracts.json"), "utf8"));
  const artifact = contracts.first_class_artifacts.find((row) => row.id === "staffing-exams");
  assert.equal(staffing.step.retained_release_output, artifact.public_artifact_path);
  assert.equal(staffing.step.retained_release_max_age_hours, artifact.hard_maximum_age_hours);
});

test("hosted publication retains a pinned staffing generation inside its hard maximum and still rebuilds the other read models", async () => {
  const output = "site/data/staffing_exams.json";
  const step = {
    id: "staffing-exams",
    command: ["tools/build_staffing_exams.mjs"],
    retained_release_output: output,
    retained_release_max_age_hours: 168,
  };
  const root = mkdtempSync(path.join(tmpdir(), "retained-staffing-release-"));
  const artifactPath = path.join(root, output);
  mkdirSync(path.dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, `${JSON.stringify({ open_window_as_of: "2026-12-10" })}\n`);
  const releasePins = new Map([[output, "pinned-digest"]]);
  try {
    assert.deepEqual(
      retainedReleaseDecision(step, { releasePins, root, buildDay: "2026-12-16" }),
      { status: "skipped", skip_reason: "retained_release_pin", retained_clock: "2026-12-10", age_days: 6 },
    );
    const expired = retainedReleaseDecision(step, { releasePins, root, buildDay: "2026-12-18" });
    assert.equal(expired.status, "failed");
    assert.match(expired.reason, /168h hard maximum/);
    assert.equal(retainedReleaseDecision(step, { root, buildDay: "2026-12-16" }), null);
    assert.equal(
      retainedReleaseDecision(step, { releasePins, root, buildDay: "" }).status,
      "failed",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  for (const execute of [runRebuildSequence, runRebuildSequenceAsync]) {
    const fixture = isolationFixture();
    try {
      fixture.registry.rebuild_sequence = [
        { id: "root", command: ["tool.mjs", "root"], after: [] },
        {
          id: "staffing-exams",
          command: ["tool.mjs", "staffing-exams"],
          retained_release_output: output,
          retained_release_max_age_hours: 168,
          after: ["root"],
        },
        { id: "dependent", command: ["tool.mjs", "dependent"], after: ["staffing-exams"] },
      ];
      const kept = path.join(fixture.root, output);
      mkdirSync(path.dirname(kept), { recursive: true });
      writeFileSync(kept, `${JSON.stringify({ open_window_as_of: "2026-12-10" })}\n`);
      const env = { ...process.env, CROL_BUILD_DAY: "2026-12-16" };
      const { results } = await execute(fixture.registry, fixture.root, env, { releasePins });
      const byId = Object.fromEntries(results.map((row) => [row.id, row]));
      assert.equal(byId.root.status, "succeeded");
      assert.equal(byId["staffing-exams"].status, "skipped");
      assert.equal(byId["staffing-exams"].skip_reason, "retained_release_pin");
      assert.equal(byId["staffing-exams"].retained_clock, "2026-12-10");
      assert.equal(existsSync(fixture.marker("staffing-exams")), false);
      assert.equal(byId.dependent.status, "succeeded");
      assert.ok(existsSync(fixture.marker("dependent")));
      const receipt = writeRebuildReceipt(fixture.root, results, { now: "2026-12-16T09:22:20.000Z" });
      assert.equal(rebuildProcessExitCode(receipt), 0);

      writeFileSync(kept, `${JSON.stringify({ open_window_as_of: "2026-12-10" })}\n`);
      const expiredRun = await execute(fixture.registry, fixture.root, {
        ...process.env,
        CROL_BUILD_DAY: "2026-12-18",
      }, { releasePins });
      const expiredById = Object.fromEntries(expiredRun.results.map((row) => [row.id, row]));
      assert.equal(expiredById["staffing-exams"].status, "skipped");
      assert.equal(expiredById["staffing-exams"].skip_reason, "retained_release_expired");
      assert.match(expiredById["staffing-exams"].reason, /hard maximum/);
      assert.equal(existsSync(fixture.marker("staffing-exams")), false);
      assert.equal(expiredById.dependent.status, "succeeded");
      assert.ok(existsSync(fixture.marker("dependent")));
      assert.equal(rebuildProcessExitCode(writeRebuildReceipt(fixture.root, expiredRun.results, {
        now: "2026-12-18T00:00:00.000Z",
      })), 0);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("a real retained staffing release manifest does not extend its data clock past the hard maximum", () => {
  const manifest = JSON.parse(readFileSync(
    path.join(REPO_ROOT, "test/fixtures/retained_staffing_exams/release-manifest.json"),
    "utf8",
  ));
  assert.equal(manifest.dataset_id, "staffing-exams");
  assert.equal(manifest.release_id, "20261213T152134Z-4857eac71ff3");
  assert.equal(manifest.observed_at, "2026-12-13T15:21:34.033Z");
  const step = {
    id: "staffing-exams",
    command: ["tools/build_staffing_exams.mjs"],
    retained_release_output: "site/data/staffing_exams.json",
    retained_release_max_age_hours: 168,
  };
  const root = mkdtempSync(path.join(tmpdir(), "real-retained-staffing-"));
  const artifactPath = path.join(root, step.retained_release_output);
  mkdirSync(path.dirname(artifactPath), { recursive: true });
  // The release manifest was published on 2026-12-13, but the retained artifact
  // it serves carries its own 2026-12-10 open-window clock. At the real clock
  // 2026-12-19 the data is nine days old, so the manifest publication stamp must
  // never extend the 168-hour data maximum.
  writeFileSync(artifactPath, `${JSON.stringify({ open_window_as_of: "2026-12-10" })}\n`);
  try {
    const decision = retainedReleaseDecision(step, {
      releasePins: new Map([[step.retained_release_output, "pinned-digest"]]),
      root,
      buildDay: "2026-12-19",
    });
    assert.equal(decision.status, "failed");
    assert.match(decision.reason, /168h hard maximum \(9 days; clock 2026-12-10\)/);
    assert.equal(decision.status === "skipped", false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the private story-signal route is rebuilt after the comparative evaluation", () => {
  const registry = readRegistry(REPO_ROOT);
  const byId = new Map(registry.rebuild_sequence.map((step, index) => [step.id, { step, index }]));
  const evaluation = byId.get("comparative-evaluation");
  const projection = byId.get("story-signal-projection");
  assert.ok(evaluation, "committed-read-models.json must register comparative-evaluation");
  assert.ok(projection, "committed-read-models.json must register story-signal-projection");
  assert.deepEqual(projection.step.command, ["tools/build_story_signal_projection.mjs"]);
  assert.ok(
    evaluation.index < projection.index,
    "comparative-evaluation must run before story-signal-projection",
  );
  assert.ok(
    (projection.step.after || []).includes("comparative-evaluation"),
    "story-signal-projection must declare comparative-evaluation as a dependency",
  );
  assert.ok(
    (registry.additional_gate_builders || []).includes("tools/build_story_signal_projection.mjs"),
    "the projection builder must stay a declared gate or the registry drift check rejects the new step",
  );
  assert.ok(
    publishedPaths(registry).includes("test/fixtures/comparative_signal_evaluation/frozen-cases.json"),
    "a recorded peer-count inspection must be on a path the refresh commits",
  );
});

test("a failing rebuild step still reaches the summary and pull-request steps, and the run stays visibly red", () => {
  const workflow = readFileSync(WORKFLOW, "utf8");
  const [workflowModel] = parseWorkflowText(workflow, { filename: WORKFLOW });
  const workflowSteps = workflowModel.jobs.refresh.steps;
  const semanticStep = (title) => {
    const step = workflowSteps.find(({ name }) => name === title);
    assert.ok(step, `workflow has no parsed step named "${title}"`);
    return step;
  };
  const steps = workflow.split(/^ {6}- name:/m).slice(1).map((body) => `- name:${body}`);
  const named = (title) => {
    const step = steps.find((body) => body.startsWith(`- name: ${title}`));
    assert.ok(step, `workflow has no step named "${title}"`);
    return step;
  };
  assert.match(
    workflow,
    /timeout-minutes:\s*120/,
    "job wall must cover measured acquisition+rebuild+check-wait (up to ~102m)",
  );
  const acquire = semanticStep("Run the declared acquisition and builder for every due dataset");
  assert.equal(acquire.id, "acquire");
  assert.equal(acquire["continue-on-error"], undefined);
  const report = semanticStep("Identify failed datasets and blocked work");
  assert.equal(report.if, "failure() && steps.acquire.outcome == 'failure'");
  const directory = mkdtempSync(path.join(tmpdir(), "first-class-refresh-diagnostic-"));
  try {
    mkdirSync(path.join(directory, ".artifacts"));
    symlinkSync(path.join(REPO_ROOT, "tools"), path.join(directory, "tools"), "dir");
    writeFileSync(path.join(directory, ".artifacts/first-class-refresh-receipt.json"), JSON.stringify({
      schema: "cityscroll.first_class_refresh_receipt.v1",
      status: "failed",
      commands: [{
        kind: "acquisition",
        command: ["node", "tools/payments.mjs", "--secret=private"],
        status: "failed",
        source_contract_ids: ["checkbook-spending"],
        artifact_paths: ["site/data/analytics_payments.json"],
      }],
    }));
    const summary = path.join(directory, "summary.md");
    const result = spawnSync("bash", ["-c", report.run], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^::error file=tools\/payments\.mjs,title=acquisition failed::analytics_payments\.json$/m);
    assert.doesNotMatch(result.stdout, /private/);
    const summaryText = readFileSync(summary, "utf8");
    assert.match(summaryText, /analytics_payments\.json/);
    assert.match(summaryText, /checkbook-spending/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const rebuild = named("Rebuild the committed read models the refreshed datasets feed");
  assert.match(rebuild, /id:\s*rebuild/);
  assert.match(rebuild, /continue-on-error:\s*true/, "a failed rebuild step must not fail the job or skip the steps after it");
  // continue-on-error on the rebuild step is what keeps these steps running
  // with their ordinary default (success()) condition — an always() override
  // here would also run them against a genuinely broken checkout if an
  // earlier, non-continue-on-error step had failed, which these must not do.
  for (const title of ["Write the combined first-class refresh run receipt", "Summarise what refreshed", "Open a pull request with the refreshed datasets"]) {
    assert.doesNotMatch(named(title), /^\s*if:/m, `"${title}" must run under the default success() condition, not always()`);
  }
  const openPr = named("Open a pull request with the refreshed datasets");
  assert.match(
    openPr,
    /FIRST_CLASS_SKIP_QUEUE_WAIT:/,
    "open-PR must be able to skip the check wait when rebuild already failed",
  );
  assert.match(
    openPr,
    /steps\.rebuild\.outcome != 'success'/,
    "skip-queue-wait must key off the rebuild step outcome",
  );
  const verify = semanticStep("Require a verified publication tree");
  assert.ok(workflowSteps.indexOf(verify) < workflowSteps.indexOf(semanticStep("Open a pull request with the refreshed datasets")));
  assert.equal(verify.env.VERIFIED, "${{ steps.rebuild.outputs.publishable }}");
  assert.equal(verify.env.REQUIRED_FAILED, "${{ steps.acquire.outputs.required_failed }}");
  for (const [VERIFIED, REQUIRED_FAILED, allowed] of [
    ["true", "true", true], ["true", "false", true], ["true", "", false], ["", "true", false], ["false", "false", false],
  ]) {
    assert.equal(spawnSync("bash", ["-c", verify.run], { env: { VERIFIED, REQUIRED_FAILED } }).status === 0, allowed);
  }
  const required = semanticStep("Report required dataset failures after publication");
  assert.ok(workflowSteps.indexOf(required) > workflowSteps.indexOf(semanticStep("Open a pull request with the refreshed datasets")));
  assert.equal(required.if, "always() && steps.acquire.outputs.required_failed == 'true'");
  assert.equal(spawnSync("bash", ["-c", required.run]).status, 1);
  const failClosed = semanticStep("Fail the run if the rebuild reported a problem");
  assert.equal(failClosed.if, "always()", "the final visibility check must run even if a later step also failed");
  for (const [outcome, expectedStatus] of [["failure", 1], ["skipped", 0], ["success", 0]]) {
    const result = spawnSync("bash", ["-c", failClosed.run.replaceAll("${{ steps.rebuild.outcome }}", outcome)], {
      encoding: "utf8",
    });
    assert.equal(result.status, expectedStatus, `${outcome} rebuild outcome produced unexpected exit status: ${result.stderr}`);
  }
  const summariseAt = workflowSteps.indexOf(semanticStep("Summarise what refreshed"));
  const openPrAt = workflowSteps.indexOf(semanticStep("Open a pull request with the refreshed datasets"));
  const failAt = workflowSteps.indexOf(failClosed);
  assert.ok(summariseAt >= 0 && openPrAt > summariseAt && failAt > openPrAt, "publication must happen before the run is failed for visibility");
});

test("the paths the refresh publishes are declared once and exist", () => {
  const registry = readRegistry(REPO_ROOT);
  const paths = publishedPaths(registry);
  assert.ok(paths.length, "the refresh must declare which paths it commits");
  assert.equal(new Set(paths).size, paths.length, "each published path is declared once");
  for (const entry of registry.published_paths) {
    assert.ok(existsSync(path.join(REPO_ROOT, entry.path)), `published path ${entry.path} is not in the repository`);
    assert.ok(entry.reason && entry.reason.length > 20, `published path ${entry.path} needs a stated reason`);
  }
});

test("every rebuild step writes inside a path the refresh commits", () => {
  // The second half of the drift guard. Running a builder is not publishing it:
  // a read model rebuilt outside the commit's pathspecs is regenerated and then
  // discarded, and the gate that re-derives it in check mode fails on the
  // refresh's own pull request. These are the committed documents the rebuild
  // sequence is known to write outside site/ and worker/.
  const paths = publishedPaths(readRegistry(REPO_ROOT));
  for (const written of [
    "docs/evidence/served-coverage/census.json",
    "docs/evidence/geography-subjects/located-in-audit.json",
    "docs/gap-taxonomy.md",
    "site/data/served_coverage_snapshot.json",
    "worker/src/data/keyword_search_index_shards/manifest.json",
    "warehouse/receipts/proof/community_board_payroll_identity_latest.json",
  ]) {
    assert.ok(coveredByPublishedPaths(written, paths), `${written} is rebuilt but never committed`);
  }
});

test("the publish guard reports only what the rebuild itself wrote", () => {
  const paths = ["site", "worker"];
  const before = ["site/data/dataset.json"];
  const after = ["site/data/dataset.json", "site/data/derived.json", "docs/evidence/census.json"];
  assert.deepEqual(unpublishedRebuildOutputs(before, after, paths), ["docs/evidence/census.json"]);
  // A checkout the guard cannot read is not a failure to publish.
  assert.deepEqual(unpublishedRebuildOutputs(null, after, paths), []);
  // A path that merely shares a prefix with a published one is not covered.
  assert.equal(coveredByPublishedPaths("sitemap.xml", paths), false);
});

test("the hosted commit script stages the registry's list rather than its own", () => {
  // Two hand-kept copies of the path list is how a rebuilt read model got
  // dropped between the builder that wrote it and the commit that published it.
  for (const script of [PR_SCRIPT]) {
    const text = readFileSync(script, "utf8");
    assert.match(text, /rebuild-committed-read-models\.mjs[^\n]*--published-paths/, `${script} must read the declared paths`);
    assert.doesNotMatch(text, /^\s*(commit_)?paths=\((?!\)).*$/m, `${script} must not restate the path list`);
  }
});

test("every site and Worker CI freshness test runs before refresh publication, including newly added gates", () => {
  const registry = readRegistry(REPO_ROOT);
  const workflow = readFileSync(path.join(REPO_ROOT, registry.gate_workflow), "utf8");
  const runsSiteGlob = /run: node --test test\/\*\.test\.mjs/.test(workflow)
    || (/test\/\*\.test\.mjs/.test(workflow) && /node --test[^\n]*\$\{shard_files\[@\]\}/.test(workflow));
  assert.ok(runsSiteGlob, "CI workflow must execute the full test/*.test.mjs glob (unsharded or sharded)");
  assert.match(workflow, /run: node --test\s+working-directory: worker/);
  const commands = verificationCommands(registry);
  assert.deepEqual(commands.map((command) => command.family).sort(), ["site-node", "static-standards", "worker"]);
  // The static-standards check gates run as the workflow states them, so a
  // gate added to the family is verified before publication without an edit here.
  const gates = commands.find((command) => command.family === "static-standards");
  assert.deepEqual(gates.gates, workflowGateCommands(REPO_ROOT, registry));
  const gateTools = new Set(gates.gates.map(([tool]) => tool));
  for (const builder of workflowGateBuilders(REPO_ROOT)) assert.ok(gateTools.has(builder), `${builder} check gate is not verified`);
  assert.ok(gateTools.has("tools/build_agency_entity_publication.mjs"));
  const site = commands.find((command) => command.family === "site-node");
  // The expansion reads the directory at execution time, not a frozen list of
  // today's failing tests. Future in-process freshness assertions run too.
  for (const file of readdirSync(path.join(REPO_ROOT, "test")).filter((file) => file.endsWith(".test.mjs"))) {
    assert.ok(site.args.includes(`test/${file}`), `${file} has no registry verification entry`);
  }
  const worker = commands.find((command) => command.family === "worker");
  assert.equal(worker.cwd, path.join(REPO_ROOT, "worker"));
  assert.deepEqual(worker.args, ["--test"]);
  const runner = readFileSync(path.join(REPO_ROOT, "ops/first-class-refresh/rebuild-committed-read-models.mjs"), "utf8");
  assert.match(runner, /verifyFreshnessTests\(registry, ROOT, env\)/);
  assert.match(runner, /prefetchHistory\(\{ root, family: "site-node", shard: 1, shardCount: 1, env \}\)/);
  assert.match(runner, /writeRebuildReceipt\([\s\S]*verification/);
  assert.doesNotMatch(readFileSync(WORKFLOW, "utf8"), /--rebuild-only/);
});

test("the refresh workflow installs the same site verification dependencies CI site-node needs", () => {
  const refresh = readFileSync(WORKFLOW, "utf8");
  assert.match(refresh, /npm ci --ignore-scripts --no-audit --no-fund/);
  assert.match(refresh, /tools\/source_verification_requirements\.txt/);
  assert.match(refresh, /Install site verification dependencies/);
});

test("a verification-only failure is named in the rebuild receipt and keeps the rebuild step red", () => {
  // Regression for the 2026-11-09 refresh: every rebuild step succeeded and the
  // receipt reported failed=0, but post-rebuild site-node verification failed
  // and set exit status 1 without rewriting the receipt. The workflow then
  // failed the run for "rebuild reported a problem" with no named cause.
  const root = mkdtempSync(path.join(tmpdir(), "first-class-rebuild-verification-"));
  try {
    const steps = [
      { id: "root", tool: "tool.mjs", status: "succeeded" },
      { id: "leaf", tool: "tool.mjs", status: "succeeded" },
    ];
    const receipt = writeRebuildReceipt(root, steps, {
      now: "2026-11-09T17:40:47.782Z",
      verification: [
        { family: "site-node", status: "failed", exit_code: 1 },
        { family: "worker", status: "succeeded" },
      ],
    });
    assert.equal(receipt.failed, 0);
    assert.equal(receipt.succeeded, 2);
    assert.equal(receipt.verification.failed, 1);
    assert.equal(receipt.verification.succeeded, 1);
    assert.deepEqual(
      receipt.verification.families.map((row) => ({ family: row.family, status: row.status })),
      [
        { family: "site-node", status: "failed" },
        { family: "worker", status: "succeeded" },
      ],
    );
    assert.equal(rebuildProcessExitCode(receipt), 1);

    const healthy = writeRebuildReceipt(root, steps, {
      now: "2026-11-09T17:40:47.782Z",
      verification: [
        { family: "site-node", status: "succeeded" },
        { family: "worker", status: "succeeded" },
      ],
    });
    assert.equal(rebuildProcessExitCode(healthy), 0);

    const stranded = writeRebuildReceipt(root, steps, {
      now: "2026-11-09T17:40:47.782Z",
      stranded: ["docs/unexpected.json"],
      verification: [
        { family: "site-node", status: "succeeded" },
        { family: "worker", status: "succeeded" },
      ],
    });
    assert.deepEqual(stranded.stranded, ["docs/unexpected.json"]);
    assert.equal(rebuildProcessExitCode(stranded), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the rebuild's dependency order includes all required predecessors", () => {
  const complete = new Set();
  for (const step of readRegistry(REPO_ROOT).rebuild_sequence) {
    for (const dependency of step.after || []) assert.ok(complete.has(dependency), `${step.id} precedes ${dependency}`);
    complete.add(step.id);
  }
});

test("the data-source graph is built after the depot step restamps one of its declared inputs", () => {
  // The graph records a digest of every declared input, and its check gate
  // compares the generated files with those inputs as they are when
  // verification runs. The depot step stamps the day into the gap taxonomy, so
  // a graph built before it fails that gate on the first refresh of each day.
  const taxonomy = path.relative(REPO_ROOT, GAP_TAXONOMY_PATH);
  assert.ok(declaredInputPaths().includes(taxonomy), `${taxonomy} is no longer a declared graph input`);
  assert.match(readFileSync(path.join(REPO_ROOT, "tools/depot_rederive.mjs"), "utf8"), /writeFileSync\(GAP_TAXONOMY_PATH,/);
  const sequence = readRegistry(REPO_ROOT).rebuild_sequence;
  const graph = sequence.find((step) => step.command[0] === "tools/data_source_graph.mjs");
  const depot = sequence.find((step) => step.command[0] === "tools/depot_rederive.mjs");
  assert.ok(graph.after.includes(depot.id), `${graph.id} must run after ${depot.id}`);
  assert.ok(sequence.indexOf(depot) < sequence.indexOf(graph));
  assert.ok(!(depot.after || []).includes(graph.id));
});

test("publication retains a previously covered board after HTTP failure or unexplained empty extraction", () => {
  const previous = { by_board: { "manhattan-cb-10": [{}] }, rows: [{}] };
  const attempt = { by_board: {}, rows: [], receipts: [{ board_id: "manhattan-cb-10", role: "upcoming_meetings", state: "unavailable", state_reason: "http_error", observed_receipt: { fetch_status: "403" } }] };
  assert.equal(meetingPublicationFindings(previous, attempt)[0].http_status, "403");
  assert.equal(meetingPublicationFindings(previous, attempt)[0].cause_class, "publisher_change");
  attempt.receipts[0].state = "checked-empty";
  attempt.receipts[0].state_reason = "no_explicit_records";
  attempt.receipts[0].observed_receipt = { fetch_status: "200", status: "ok", reason: null };
  attempt.receipts[0].acquisition_invariants = {
    presence: { ok: true, status: "ok", fetch_status: "200", reason: null },
    population: { ok: false, extractable_count: 0, expected_kind: "event" },
    ok: false,
  };
  assert.equal(meetingPublicationFindings(previous, attempt)[0].cause_class, "parser_regression");
  assert.match(meetingPublicationFindings(previous, attempt)[0].cause, /population invariant failed/);
  attempt.receipts[0].acquisition_invariants = null;
  assert.match(meetingPublicationFindings(previous, attempt)[0].cause, /not established/);
  assert.deepEqual(meetingPublicationFindings(previous, previous), []);
});

test("attachment evidence cannot disappear behind a successful Rules refresh", () => {
  const previous = { rows: [{ request_id: "rule-1", rule_evidence_densify: { method: "city_record_getfile_pdf_v1" }, rule_evidence: { citation_keys: ["fixture:1"] } }] };
  assert.deepEqual(missingAttachmentProof(previous, { rows: [{ request_id: "rule-1" }] }), ["rule-1"]);
  assert.deepEqual(missingAttachmentProof(previous, previous), []);
  // A record that actually left the source population is not manufactured.
  assert.deepEqual(missingAttachmentProof(previous, { rows: [] }), []);
});


test("new named roll calls must belong to their exact event and agenda item", () => {
  const action = { agenda_item_id: "item-1", votes: { person_count: 9, event_id: null, event_item_id: null } };
  const snapshot = { by_notice: { notice: { event: { event_id: "event-1" }, matters: [{ matter_id: "matter-1", item_actions: [action] }] } } };
  assert.equal(unboundRollCalls(snapshot).length, 1);
  action.votes.event_id = "event-1";
  action.votes.event_item_id = "item-1";
  assert.deepEqual(unboundRollCalls(snapshot), []);
  action.votes.event_item_id = "different-item";
  assert.equal(unboundRollCalls(snapshot).length, 1);
});


test("the Data health freshness report is publishable with its dependent page", () => {
  const report = "site/data/first_class_freshness_report.json";
  assert.ok(coveredByPublishedPaths(report, publishedPaths(readRegistry(REPO_ROOT))));
  const ignored = spawnSync("git", ["check-ignore", "--no-index", "-q", report], { cwd: REPO_ROOT });
  assert.equal(ignored.status, 1, "the report must travel with the committed page that reads it");
});


test("refresh checkout supplies the same complete history as CI to the test families", () => {
  for (const file of [WORKFLOW, path.join(REPO_ROOT, ".github/workflows/ci.yml")]) {
    const steps = readFileSync(file, "utf8").split(/^ {6}- /m);
    const checkout = steps.find((step) => step.startsWith("uses: actions/checkout@"));
    assert.ok(checkout);
    assert.match(checkout, /^          fetch-depth: 0$/m);
  }
});

// A minimal rebuild-step fixture: a small tool that writes a marker file for
// its own id, unless the caller named it in FORCE_FAIL, in which case it exits
// non-zero and writes nothing. dirtyPaths() stands down outside a git working
// tree, so a plain scratch directory is enough — no repository fixture needed.
function isolationFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "first-class-rebuild-isolation-"));
  const tool = path.join(root, "tool.mjs");
  writeFileSync(
    tool,
    [
      'import { writeFileSync } from "node:fs";',
      "const id = process.argv[2];",
      'const forced = (process.env.FORCE_FAIL || "").split(",").filter(Boolean);',
      "if (forced.includes(id)) { console.error(`forced failure: ${id}`); process.exit(1); }",
      'writeFileSync(`${id}.marker`, "built\\n");',
    ].join("\n"),
  );
  const registry = {
    schema: "cityscroll.committed_read_model_rebuild.v1",
    published_paths: [{ path: "site", reason: "test fixture" }],
    not_rebuilt: [],
    rebuild_sequence: [
      { id: "root", command: ["tool.mjs", "root"], after: [] },
      { id: "leaf-a", command: ["tool.mjs", "leaf-a"], after: ["root"] },
      { id: "leaf-b", command: ["tool.mjs", "leaf-b"], after: ["root"] },
      { id: "dependent", command: ["tool.mjs", "dependent"], after: ["leaf-a"] },
    ],
  };
  return { root, registry, marker: (id) => path.join(root, `${id}.marker`) };
}

test("one failed rebuild step is isolated: independent steps still run, only its own dependents are skipped", () => {
  const fixture = isolationFixture();
  try {
    const { results, stranded } = runRebuildSequence(fixture.registry, fixture.root, {
      ...process.env,
      FORCE_FAIL: "leaf-a",
    });
    assert.deepEqual(stranded, []);
    const byId = Object.fromEntries(results.map((row) => [row.id, row]));
    assert.equal(byId.root.status, "succeeded");
    assert.ok(existsSync(fixture.marker("root")));
    assert.equal(byId["leaf-a"].status, "failed");
    assert.ok(!existsSync(fixture.marker("leaf-a")), "the failed step must not have written its output");
    // leaf-b shares no dependency with leaf-a and must still have run: this is
    // "the datasets that refreshed successfully" from a sibling failure.
    assert.equal(byId["leaf-b"].status, "succeeded");
    assert.ok(existsSync(fixture.marker("leaf-b")));
    // Only the step that actually depends on the failed one is blocked.
    assert.equal(byId.dependent.status, "skipped");
    assert.equal(byId.dependent.blocked_by, "leaf-a");
    assert.ok(!existsSync(fixture.marker("dependent")));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a failed warehouse exam refresh blocks the later receipt rebuild but preserves unrelated work", async () => {
  const sources = JSON.parse(readFileSync(path.join(REPO_ROOT, "site/data/source_contracts.json"), "utf8"));
  const exams = sources.first_class_artifacts.find((artifact) => artifact.id === "staffing-exams");
  for (const execute of [runRebuildSequence, runRebuildSequenceAsync]) {
    const fixture = isolationFixture();
    try {
      fixture.registry.rebuild_sequence.find((step) => step.id === "leaf-a").covers = [
        "worker/scripts/build_remote_mcp_evidence.mjs",
      ];
      const inputBlockers = warehouseRebuildBlockers(sources, {
        commands: [{ kind: "owning-builder", command: exams.builder_command, status: "failed" }],
      }, fixture.registry.rebuild_sequence);
      const { results } = await execute(fixture.registry, fixture.root, process.env, { inputBlockers });
      assert.deepEqual(results.map(({ id, status, blocked_by }) => [id, status, blocked_by]), [
        ["root", "succeeded", undefined],
        ["leaf-a", "skipped", "staffing-exams"],
        ["leaf-b", "succeeded", undefined],
        ["dependent", "skipped", "leaf-a"],
      ]);
      assert.ok(existsSync(fixture.marker("leaf-b")));
      assert.equal(existsSync(fixture.marker("leaf-a")), false);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("when every rebuild step fails, nothing is rebuilt and the run reports it rather than publishing partial data", () => {
  const fixture = isolationFixture();
  try {
    const { results } = runRebuildSequence(fixture.registry, fixture.root, {
      ...process.env,
      // Failing the root is enough to cascade a skip through every dependent,
      // which is the shape a real total failure takes: nothing downstream of
      // the first stage can run either.
      FORCE_FAIL: "root",
    });
    assert.deepEqual(
      results.map((row) => row.status),
      ["failed", "skipped", "skipped", "skipped"],
    );
    assert.ok(results.every((row) => !existsSync(fixture.marker(row.id))));
    const byId = Object.fromEntries(results.map((row) => [row.id, row]));
    assert.equal(byId["leaf-a"].blocked_by, "root");
    assert.equal(byId["leaf-b"].blocked_by, "root");
    // Transitively blocked: dependent's immediate predecessor is leaf-a, which
    // itself never ran, so it reports the dependency that actually stopped it.
    assert.equal(byId.dependent.blocked_by, "leaf-a");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("refresh restamps land map-point receipts and assistant-setup digests after site rebuild", () => {
  const registry = readRegistry(REPO_ROOT);
  const mapPoints = registry.rebuild_sequence.find((step) => step.id === "land-project-map-points");
  assert.ok(mapPoints, "land-project-map-points must restamp the receipt the Shared browser site artifact checks");
  assert.deepEqual(mapPoints.command, ["tools/build_land_project_map_points.mjs"]);
  assert.ok(mapPoints.after.includes("derived-json-build-boundary"));

  const assistant = registry.rebuild_sequence.find((step) => step.id === "assistant-setup-capture");
  assert.ok(assistant, "assistant-setup-capture must restamp digests capability_discovery verifies");
  assert.deepEqual(assistant.command, ["tools/capture_assistant_setup_evidence.py"]);
  assert.equal(assistant.runtime, "python3");
  assert.ok(assistant.after.includes("capture-site"));
});

test("async DAG rebuild runs independent waves concurrently, isolates failures, and skips visual captures cleanly when requested", async () => {
  const fixture = isolationFixture();
  try {
    const registry = {
      ...fixture.registry,
      rebuild_sequence: [
        ...fixture.registry.rebuild_sequence,
        { id: "capture-site", command: ["tool.mjs", "capture-site"], after: ["root"] },
        { id: "assistant-setup-capture", command: ["tool.mjs", "assistant-setup-capture"], after: ["capture-site"] },
      ],
    };
    const { results, stranded } = await runRebuildSequenceAsync(registry, fixture.root, { ...process.env }, {
      concurrency: 3,
      skipCaptures: true,
    });
    assert.deepEqual(stranded, []);
    const byId = Object.fromEntries(results.map((row) => [row.id, row]));
    assert.equal(byId.root.status, "succeeded");
    assert.equal(byId["leaf-a"].status, "succeeded");
    assert.equal(byId["leaf-b"].status, "succeeded");
    assert.equal(byId.dependent.status, "succeeded");
    assert.equal(byId["capture-site"].status, "skipped");
    assert.equal(byId["capture-site"].skip_reason, "visual_captures_skipped");
    assert.equal(byId["assistant-setup-capture"].status, "skipped");
    assert.equal(byId["assistant-setup-capture"].skip_reason, "visual_captures_skipped");

    const receipt = writeRebuildReceipt(fixture.root, results, { now: "2026-11-28T22:00:00.000Z" });
    assert.equal(rebuildProcessExitCode(receipt), 0, "opt-in visual capture skips must not fail the rebuild exit code");

    // A failing predecessor still blocks only its real dependents in async wave mode.
    const failedRun = await runRebuildSequenceAsync(fixture.registry, fixture.root, {
      ...process.env,
      FORCE_FAIL: "leaf-a",
    }, { concurrency: 3 });
    const failedById = Object.fromEntries(failedRun.results.map((row) => [row.id, row]));
    assert.equal(failedById.root.status, "succeeded");
    assert.equal(failedById["leaf-a"].status, "failed");
    assert.equal(failedById["leaf-b"].status, "succeeded");
    assert.equal(failedById.dependent.status, "skipped");
    assert.equal(failedById.dependent.blocked_by, "leaf-a");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("the test families run without the host's retained warehouse, as pull request CI does", () => {
  const host = { PATH: "/usr/bin", CITYSCROLL_WAREHOUSE_ROOT: "/srv/retained-warehouse", GH_TOKEN: "fixture" };
  assert.deepEqual(verificationEnv(host), { PATH: "/usr/bin", GH_TOKEN: "fixture", CS10_SKIP_LIVE_CANARY: "true" });
  assert.equal(host.CITYSCROLL_WAREHOUSE_ROOT, "/srv/retained-warehouse", "the rebuild's own environment is left alone");
  assert.deepEqual(verificationEnv({}), { CS10_SKIP_LIVE_CANARY: "true" });
});

test("verificationEnv strips host orchestrator settings while preserving baseline env", () => {
  const host = {
    PATH: "/usr/bin",
    GH_TOKEN: "fixture",
    CITYSCROLL_WAREHOUSE_ROOT: "/srv/retained-warehouse",
    CITYSCROLL_DOCUMENT_READER: "/srv/reader.mjs",
    CITYSCROLL_DATA_STATE_DIR: "/srv/state",
    CITYSCROLL_REBUILD_PYTHON_BIN: "/srv/python/bin",
    CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket",
    FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS: "4500000",
    FIRST_CLASS_REFRESH_STARTED_AT: "2026-12-25T00:00:00Z",
    WAREHOUSE_REFRESH_PROOF: "/tmp/proof",
  };
  assert.deepEqual(verificationEnv(host), { PATH: "/usr/bin", GH_TOKEN: "fixture", CS10_SKIP_LIVE_CANARY: "true" });
  assert.equal(host.CITYSCROLL_DOCUMENT_READER, "/srv/reader.mjs", "the input environment is not mutated");
  assert.equal(host.FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS, "4500000");
});

test("prepareLikePullRequestCi strips host warehouse env before running preparation commands", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "prep-env-strip-"));
  let res = null;
  try {
    const outFile = path.join(scratch, "seen.json");
    writeFileSync(
      path.join(scratch, "probe.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ wh: process.env.CITYSCROLL_WAREHOUSE_ROOT ?? null, skip: process.env.CS10_SKIP_LIVE_CANARY ?? null }));\n`,
    );
    res = prepareLikePullRequestCi(
      scratch,
      [{ id: "probe", command: ["probe.mjs"], restores: [], sets_aside: [] }],
      { PATH: process.env.PATH, CITYSCROLL_WAREHOUSE_ROOT: "/srv/retained-warehouse" },
      "test-prep",
    );
    assert.equal(res.failure, null);
    assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), { wh: null, skip: "true" });
  } finally {
    if (res?.snapshot) restoreTree(scratch, res.snapshot);
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("verifyFreshnessTests strips host warehouse env for check gates", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "gate-env-strip-"));
  try {
    const outFile = path.join(scratch, "seen.json");
    mkdirSync(path.join(scratch, ".github/workflows"), { recursive: true });
    mkdirSync(path.join(scratch, "tools"), { recursive: true });
    writeFileSync(
      path.join(scratch, ".github/workflows/ci.yml"),
      `jobs:\n  verify:\n    steps:\n      - name: Check gate\n        if: matrix.family == 'static-standards'\n        run: node tools/gate.mjs --check\n`,
    );
    writeFileSync(
      path.join(scratch, "tools/gate.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ wh: process.env.CITYSCROLL_WAREHOUSE_ROOT ?? null, skip: process.env.CS10_SKIP_LIVE_CANARY ?? null }));\n`,
    );
    const results = verifyFreshnessTests(
      {
        gate_workflow: ".github/workflows/ci.yml",
        gate_family: "static-standards",
        verification: [{ family: "static-standards", workflow_check_gates: true }],
        verification_preparation: [],
      },
      scratch,
      { PATH: process.env.PATH, CITYSCROLL_WAREHOUSE_ROOT: "/srv/retained-warehouse" },
    );
    assert.deepEqual(results, [{ family: "static-standards", status: "succeeded" }]);
    assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), { wh: null, skip: "true" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("verificationSpawnArgs bounds node --test worker concurrency when CITYSCROLL_VERIFY_TEST_CONCURRENCY is set", () => {
  assert.deepEqual(verificationSpawnArgs(["--test", "a.test.mjs"], {}), ["--test", "a.test.mjs"]);
  assert.deepEqual(
    verificationSpawnArgs(["--test", "a.test.mjs"], { CITYSCROLL_VERIFY_TEST_CONCURRENCY: "2" }),
    ["--test", "--test-concurrency=2", "a.test.mjs"],
  );
  assert.deepEqual(
    verificationSpawnArgs(["--test"], { CITYSCROLL_VERIFY_TEST_CONCURRENCY: "1" }),
    ["--test", "--test-concurrency=1"],
  );
});

test("rebuild-committed-read-models CLI runs even when invoked through a symlinked directory path", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "rebuild-symlink-cli-"));
  try {
    const repoLink = path.join(scratch, "repo-link");
    symlinkSync(REPO_ROOT, repoLink);
    const viaSymlink = path.join(repoLink, "ops/first-class-refresh/rebuild-committed-read-models.mjs");
    const run = spawnSync(process.execPath, [viaSymlink, "--published-paths"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.trim().split("\n").filter(Boolean);
    assert.ok(lines.length > 0, "CLI invoked via symlinked path must still emit published paths");
    assert.deepEqual(lines, publishedPaths(readRegistry(REPO_ROOT)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("publishedGitPathspecs excludes only R2 datasets explicitly marked git_commit=false", () => {
  const registry = readRegistry(REPO_ROOT);
  const liveR2 = readR2DatasetRegistry(REPO_ROOT);
  assert.ok(liveR2.datasets.length >= 20);
  // Live registry: the pathspecs are the published paths plus one exclusion per path of each
  // dataset already retired from Git (git_commit=false); git_commit=true entries add none.
  const retiredPaths = liveR2.datasets
    .filter((dataset) => dataset.git_commit === false)
    .flatMap((dataset) => dataset.paths);
  assert.deepEqual(
    publishedGitPathspecs(registry, { r2Registry: liveR2, excludeR2Retired: true }),
    [...publishedPaths(registry), ...retiredPaths.map((path) => `:(exclude)${path}`)],
  );

  // Flipping git_commit=false emits exact :(exclude) pathspecs that git status respects.
  const syntheticR2 = {
    datasets: [
      { dataset_id: "kept", git_commit: true, paths: ["site/data/kept.json"] },
      { dataset_id: "retired", git_commit: false, paths: ["site/data/retired.json", "site/data/retired_dir"] },
    ],
  };
  assert.deepEqual(r2GitRetiredPaths(syntheticR2), ["site/data/retired.json", "site/data/retired_dir"]);
  const pathspecs = publishedGitPathspecs(registry, { r2Registry: syntheticR2, excludeR2Retired: true });
  assert.ok(pathspecs.includes(":(exclude)site/data/retired.json"));
  assert.ok(pathspecs.includes(":(exclude)site/data/retired_dir"));
  assert.ok(!pathspecs.includes(":(exclude)site/data/kept.json"));

  const scratch = mkdtempSync(path.join(tmpdir(), "r2-git-retire-"));
  try {
    const git = (...args) => spawnSync("git", ["-C", scratch, ...args], { encoding: "utf8" });
    assert.equal(git("init", "-q", "-b", "main").status, 0);
    git("config", "user.email", "test@invalid");
    git("config", "user.name", "Test");
    mkdirSync(path.join(scratch, "site/data/retired_dir"), { recursive: true });
    writeFileSync(path.join(scratch, "site/data/kept.json"), '{"v":1}\n');
    writeFileSync(path.join(scratch, "site/data/retired.json"), '{"v":1}\n');
    writeFileSync(path.join(scratch, "site/data/retired_dir/shard.json"), '{"v":1}\n');
    assert.equal(git("add", ".").status, 0);
    assert.equal(git("commit", "-q", "-m", "init").status, 0);

    // Mutate only the retired files: git status with the exclusion pathspecs must be empty.
    writeFileSync(path.join(scratch, "site/data/retired.json"), '{"v":2}\n');
    writeFileSync(path.join(scratch, "site/data/retired_dir/shard.json"), '{"v":2}\n');
    const retiredOnly = git("status", "--porcelain", "--", "site", ":(exclude)site/data/retired.json", ":(exclude)site/data/retired_dir");
    assert.equal(retiredOnly.status, 0);
    assert.equal(retiredOnly.stdout.trim(), "");

    // Mutate a kept file: git status must still report it.
    writeFileSync(path.join(scratch, "site/data/kept.json"), '{"v":2}\n');
    const withKept = git("status", "--porcelain", "--", "site", ":(exclude)site/data/retired.json", ":(exclude)site/data/retired_dir");
    assert.equal(withKept.status, 0);
    assert.match(withKept.stdout, /site\/data\/kept\.json/);
    assert.doesNotMatch(withKept.stdout, /retired\.json/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// Retirement from Git is refused while a committed artifact can derive from the
// dataset. Continuous integration re-derives those artifacts from the tracked copy
// of each input; the refresh derives them from the fresh copy on its own host. A
// tracked copy that stops advancing makes the two disagree on the refresh's pull
// request, which is what happened when six datasets were retired at once.
test("every file the data-plane registry excuses as a reader is tracked in this repository", () => {
  // The retirement guard skips the files these lists name. A path that is not
  // tracked here excuses nothing today, and would silently excuse whatever file
  // later lands at that path without review.
  const tracked = new Set(trackedFiles(ROOT));
  const missing = [];
  for (const entry of readR2DatasetRegistry().datasets || []) {
    for (const list of ["owner_files", "served_reader_files", "release_recording_reader_files"]) {
      for (const file of entry[list] || []) {
        if (!tracked.has(file)) missing.push(`${entry.dataset_id} ${list}: ${file}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("no dataset is retired from Git while another tracked file reads it", () => {
  const live = readR2DatasetRegistry(REPO_ROOT);
  const violations = retiredDatasetReaders(live, { root: REPO_ROOT });
  assert.deepEqual(describeRetirementViolations(violations), []);
});

test("a release-group member may stop its Git commits; other derived datasets may not", () => {
  const live = readR2DatasetRegistry(REPO_ROOT);
  assert.deepEqual(
    live.datasets.filter((dataset) => dataset.git_commit === false).map((dataset) => dataset.dataset_id).sort(),
    [
      "address-index",
      "agency-constellation-lookup",
      "agency-entity-publication",
      "agency-fiscal-agency-index",
      "agency-fiscal-context",
      "agency-lobbying-funding",
      "agency-mwbe-contract-share",
      "agency-obligations-lookup",
      "agency-relationships-data",
      "agency-year-in-review",
      "analytics-first-payment-timing",
      "analytics-payments",
      "analytics-performance-evidence",
      "analytics-registered-contracts",
      "award-registration-dwell-lookup",
      "award-registration-dwell-observations",
      "bbl-mappluto-centroids-lookup",
      "bid-ledger",
      "bid-openings",
      "capital-project-history",
      "city-table-checks",
      "committee-graph-lookup",
      "community-board-activity-lookup",
      "community-board-budget-register",
      "community-board-budget-requests-lookup",
      "community-board-constellation-lookup",
      "community-board-geography-lookup",
      "community-board-meeting-index",
      "community-board-minutes-scorecard",
      "community-board-money-comparison",
      "community-board-payment-actuals",
      "contracts-ending",
      "council-expense-funding",
      "district-activity",
      "dob-cofo-lookup",
      "doing-business-warehouse-lookup",
      "entity-intelligence-lookup",
      "entity-intelligence-shards-passport-graph",
      "exam-certification-agency-refs",
      "exam-certification-constellation",
      "exam-sources",
      "historical-project-context",
      "irs-eo-bmf-ny",
      "land-outcomes-seed",
      "land-place-evidence",
      "land-place-generations",
      "land-project-catalog",
      "legal-code",
      "legislative-matter-lookup",
      "lobbying-awards-index",
      "lobbying-filings",
      "meeting-geography-backfill",
      "mih-project-lookup",
      "money-award-links",
      "mta-plan-holders",
      "mta-yearly-contracts",
      "notice-context-lookup",
      "notice-procurement-subject-buckets",
      "notice-procurement-subjects-lookup",
      "nyc-sca-prequalified-firms",
      "nycha-awarded-contracts-snapshot",
      "nys-dol-contractor-registry",
      "oath-trial-calendar",
      "ocp-awards-warehouse-lookup",
      "official-cfb-influence-lookup",
      "official-committee-memberships-lookup",
      "official-lobby-influence-lookup",
      "open-notice-document-listings",
      "open-procurement-documents",
      "organization-index",
      "oversight-findings",
      "parcel-geography",
      "parcel-open-data-spines",
      "passport-checkbook-crosswalk",
      "payroll-title-warehouse-lookup",
      "people-organizations-read-model",
      "person-hub-lookup",
      "person-votes-lookup",
      "process-conformance-lookup",
      "procurement-browse-rows-population",
      "procurement-digest-snapshot",
      "procurement-evidence",
      "procurement-planning-payload",
      "procurement-planning-thread-lookup",
      "procurement-project-history",
      "procurement-site-evidence",
      "procurement-spine-sources",
      "property-cross-domain-lookup",
      "property-resident-snapshot",
      "register-reads",
      "sbs-certified-businesses",
      "shared-meeting-read-model",
      "shared-procurement-read-model",
      "staffing-exams",
      "tax-lien-sale-bbl",
      "ulurp-recommendations-lookup",
      "vendor-paths",
      "vendor-payments",
      "zap-bbl-warehouse-lookup",
      "zap-projects-warehouse-lookup",
    ],
  );
  const filings = live.datasets.find((dataset) => dataset.dataset_id === "lobbying-filings");
  assert.equal(filings.tier, "staged");
  assert.equal(filings.publish, false, "the weekly artifact has no published release yet");
  const funding = live.datasets.find((dataset) => dataset.dataset_id === "council-expense-funding");
  assert.equal(funding.tier, "staged");
  assert.equal(funding.publish, false, "the weekly funding build is retained as an artifact");

  const pilot = live.datasets.find((dataset) => dataset.dataset_id === "shared-procurement-read-model");
  const bare = { datasets: [{ ...pilot, git_commit: false }] };
  const bareReaders = retiredDatasetReaders(bare, { root: REPO_ROOT });
  assert.ok(bareReaders.length > 0, "without release-group membership the same files still refuse retirement");
  assert.deepEqual(retiredDatasetReaders(live, { root: REPO_ROOT }), []);

  const contracts = JSON.parse(readFileSync(path.join(REPO_ROOT, "site/data/source_contracts.json"), "utf8"));
  const links = live.datasets.find((dataset) => dataset.dataset_id === "money-award-links");
  const bareGate = retiredDatasetsGatedOnTrackedCopy({ datasets: [{ ...links, git_commit: false }] }, contracts);
  assert.deepEqual(bareGate.map((violation) => violation.path), ["site/data/money_award_links.json"]);

  for (const id of [
    "agency-obligations-lookup",
    "committee-graph-lookup",
    "district-activity",
    "entity-intelligence-lookup",
    "sbs-certified-businesses",
    "zap-bbl-warehouse-lookup",
  ]) {
    const entry = live.datasets.find((dataset) => dataset.dataset_id === id);
    assert.ok(entry, `${id} is registered`);
    assert.equal(entry.git_commit, false, `${id} is restored from its pinned release`);
    assert.ok((entry.owner_files || []).length > 0, `${id} names the readers the pin hydrates`);
  }
});

test("the hosted refresh rail omits retired paths even when R2 publication fails", () => {
  const hosted = readFileSync(PR_SCRIPT, "utf8");
  assert.match(hosted, /--published-paths --exclude-r2-retired/);
});

test("refresh admission refuses an added or modified retired path, including a directory shard", () => {
  const live = readR2DatasetRegistry(REPO_ROOT);
  const violations = retiredPathViolations([
    "site/data/shared_procurement_read_model/shard-000.json",
    "site/data/money_award_links.json",
    "site/data/kept.json",
  ], live);
  assert.deepEqual(violations.map((violation) => violation.path).sort(), [
    "site/data/money_award_links.json",
    "site/data/shared_procurement_read_model/shard-000.json",
  ]);
  assert.deepEqual(retiredPathViolations(["site/data/money_award_links.json"], { datasets: [] }), []);
  const script = readFileSync(path.join(REPO_ROOT, "tools/check_refresh_mergeability.sh"), "utf8");
  assert.match(script, /--diff-filter=ACMRT/);
  assert.match(script, /check_retired_refresh_paths\.mjs/);
  const fastForward = script.indexOf("check_retired_paths\n  exit 0");
  const mergeTree = script.lastIndexOf("check_retired_paths\n  exit 0");
  assert.ok(fastForward >= 0 && mergeTree > fastForward, "both success paths check retired paths");
});

test("no dataset is retired from Git while the production freshness gate reads its tracked copy", () => {
  const live = readR2DatasetRegistry(REPO_ROOT);
  const contracts = JSON.parse(readFileSync(path.join(REPO_ROOT, "site/data/source_contracts.json"), "utf8"));
  assert.deepEqual(describeGatedRetirementViolations(retiredDatasetsGatedOnTrackedCopy(live, contracts)), []);

  // The dataset whose tracked copy went stale after retirement: flipping it is refused.
  const entry = live.datasets.find((dataset) => dataset.dataset_id === "open-notice-document-listings");
  assert.ok(entry, "open-notice-document-listings is registered");
  assert.equal(entry.git_commit, false);
  const trackedContract = { first_class_artifacts: contracts.first_class_artifacts.map((artifact) =>
    artifact.id === entry.dataset_id ? { ...artifact, freshness_source: "tracked_copy" } : artifact
  ) };
  const flipped = retiredDatasetsGatedOnTrackedCopy({ datasets: [entry] }, trackedContract);
  assert.deepEqual(flipped.map((v) => [v.dataset_id, v.path]), [["open-notice-document-listings", "site/data/open_notice_document_listings.json"]]);
  assert.match(describeGatedRetirementViolations(flipped)[0], /production freshness gate blocks on the tracked copy/);
});

test("a report-only gate or an ungated path may be retired from Git; a blocking gate may not", () => {
  const registry = { datasets: [
    { dataset_id: "blocked", git_commit: false, paths: ["site/data/blocked.json"] },
    { dataset_id: "reported", git_commit: false, paths: ["site/data/reported.json"] },
    { dataset_id: "ungated", git_commit: false, paths: ["site/data/ungated.json"] },
    { dataset_id: "committed", git_commit: true, paths: ["site/data/committed.json"] },
  ] };
  const contracts = { first_class_artifacts: [
    { id: "a-blocked", public_artifact_path: "site/data/blocked.json" },
    { id: "a-block-explicit", public_artifact_path: "site/data/committed.json", production_freshness_gate: "block" },
    { id: "a-reported", public_artifact_path: "site/data/reported.json", production_freshness_gate: "report_only" },
  ] };
  assert.deepEqual(retiredDatasetsGatedOnTrackedCopy(registry, contracts).map((v) => v.dataset_id), ["blocked"]);
});

test("the retirement guard names a reader, exempts only listed owner files, and ignores tests and data", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "r2-retire-readers-"));
  try {
    mkdirSync(path.join(scratch, "tools"), { recursive: true });
    mkdirSync(path.join(scratch, "test"), { recursive: true });
    writeFileSync(path.join(scratch, "tools/owner.mjs"), "export const f = 'site/data/widget_index.json';\n");
    writeFileSync(path.join(scratch, "tools/reader.mjs"), "export const f = 'site/data/widget_index.json';\n");
    writeFileSync(path.join(scratch, "tools/lookalike.mjs"), "export const f = 'widget_index_extra';\n");
    writeFileSync(path.join(scratch, "test/widget.test.mjs"), "export const f = 'widget_index';\n");
    mkdirSync(path.join(scratch, "ops/dagster/tests"), { recursive: true });
    writeFileSync(path.join(scratch, "ops/dagster/tests/test_widget.py"), "PATH = 'site/data/widget_index.json'\n");
    const files = [
      "tools/owner.mjs",
      "tools/reader.mjs",
      "tools/lookalike.mjs",
      "test/widget.test.mjs",
      "ops/dagster/tests/test_widget.py",
      "site/data/widget_index.json",
    ];
    const registry = {
      datasets: [
        { dataset_id: "widget", git_commit: false, paths: ["site/data/widget_index.json"], owner_files: ["tools/owner.mjs"] },
        { dataset_id: "kept", git_commit: true, paths: ["site/data/widget_index.json"] },
      ],
    };
    assert.deepEqual(retiredDatasetReaders(registry, { root: scratch, files }), [
      { dataset_id: "widget", reader: "tools/reader.mjs", name: "widget_index" },
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("hosted rebuild restores deleted files and removes partial output before the next independent step", () => {
  const { root, registry } = isolationFixture();
  try {
    mkdirSync(path.join(root, "site"));
    writeFileSync(path.join(root, "tool.mjs"), `
      import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
      const id = process.argv[2];
      if (id === "root") writeFileSync("site/input", "new");
      if (id === "leaf-a") {
        unlinkSync("site/input");
        writeFileSync("site/partial", "incomplete");
        process.exit(1);
      }
      if (id === "leaf-b") writeFileSync("site/result", readFileSync("site/input"));
    `);
    const { results } = runRebuildSequence(registry, root, process.env, { isolatePublication: true });
    assert.deepEqual(results.map(row => row.status), ["succeeded", "failed", "succeeded", "skipped"]);
    assert.equal(existsSync(path.join(root, "site/partial")), false);
    assert.equal(readFileSync(path.join(root, "site/result"), "utf8"), "new");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed or blocked builder withholds publication even when global checks pass", () => {
  const registry = { rebuild_sequence: [{ id: "publication-guard" }, { id: "leaf" }],
    verification: [{ family: "site-node" }, { family: "worker" }] };
  const receipt = {
    schema: "cityscroll.first_class_rebuild_receipt.v1",
    steps: [{ id: "publication-guard", status: "succeeded" }, { id: "leaf", status: "succeeded" }],
    verification: { families: [{ family: "site-node", status: "succeeded" }, { family: "worker", status: "succeeded" }] },
  };
  assert.equal(verifiedPublication(registry, receipt), true);
  const failedLeaf = { ...receipt, steps: [{ id: "publication-guard", status: "succeeded" }, { id: "leaf", status: "failed" }] };
  assert.equal(verifiedPublication(registry, failedLeaf), false);
  const blockedLeaf = { ...receipt, steps: [{ id: "publication-guard", status: "succeeded" }, { id: "leaf", status: "skipped", blocked_by: "input" }] };
  assert.equal(verifiedPublication(registry, blockedLeaf), false);
  assert.equal(verifiedPublication(registry, { ...receipt, stranded: ["unexpected.json"] }), false);
  assert.equal(verifiedPublication(registry, { ...receipt, verification: null }), false);
  assert.equal(verifiedPublication(registry, { ...receipt, steps: [] }), false);
  receipt.verification.families[0].status = "failed";
  assert.equal(verifiedPublication(registry, receipt), false);
  receipt.verification.families[0].status = "succeeded";
  receipt.steps[0].status = "failed";
  assert.equal(verifiedPublication(registry, receipt), false);
});

function pinnedKeepFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "first-class-rebuild-hold-"));
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  const lookup = "site/data/lookup.json";
  writeFileSync(path.join(root, lookup), "pinned\n");
  writeFileSync(path.join(root, "tool.mjs"), `
    import { readFileSync, writeFileSync } from "node:fs";
    const id = process.argv[2];
    if (id === "restamp") writeFileSync("${lookup}", "restamped\\n");
    if (id === "reader") writeFileSync("site/reader.out", readFileSync("${lookup}"));
  `);
  const registry = {
    schema: "cityscroll.committed_read_model_rebuild.v1",
    published_paths: [{ path: "site", reason: "test fixture" }],
    not_rebuilt: [],
    rebuild_sequence: [
      { id: "restamp", command: ["tool.mjs", "restamp"], after: [], keeps_release_outputs: [lookup] },
      { id: "reader", command: ["tool.mjs", "reader"], after: ["restamp"] },
    ],
  };
  const pins = new Map([[lookup, createHash("sha256").update("pinned\n").digest("hex")]]);
  return { root, registry, pins, lookup };
}

test("a Git-only rebuild holding pinned outputs does not keep a restamped release a held output reads", () => {
  // Regression for the first hosted refresh after pinned outputs were held for
  // the whole rebuild: the entity-intelligence steps kept a restamped lookup,
  // the held agency constellation and process-conformance lookups then failed
  // their freshness gates against it, and the run opened no pull request.
  const held = pinnedKeepFixture();
  try {
    assert.deepEqual(hostedAdvanceableOutputs(held.registry, held.root, { [HOLD_PINNED_OUTPUTS]: "1" }), []);
    const env = { ...process.env, [HOLD_PINNED_OUTPUTS]: "1" };
    const { results } = runRebuildSequence(held.registry, held.root, env, { isolatePublication: true, releasePins: held.pins });
    assert.deepEqual(results.map((row) => row.status), ["succeeded", "succeeded"]);
    assert.equal(readFileSync(path.join(held.root, held.lookup), "utf8"), "pinned\n");
    assert.equal(readFileSync(path.join(held.root, "site/reader.out"), "utf8"), "pinned\n");
    assert.deepEqual(resealAdvancedReleasePins(held.root, held.pins, hostedAdvanceableOutputs(held.registry, held.root, env)), []);
  } finally {
    rmSync(held.root, { recursive: true, force: true });
  }
  // Without the hold the declared keep still advances, as the warehouse rail expects.
  const open = pinnedKeepFixture();
  try {
    const env = { ...process.env };
    delete env[HOLD_PINNED_OUTPUTS];
    assert.deepEqual(hostedAdvanceableOutputs(open.registry, open.root, env), [open.lookup]);
    runRebuildSequence(open.registry, open.root, env, { isolatePublication: true, releasePins: open.pins });
    assert.equal(readFileSync(path.join(open.root, "site/reader.out"), "utf8"), "restamped\n");
  } finally {
    rmSync(open.root, { recursive: true, force: true });
  }
});

function verificationPreparationFixture(prepareExit = 0) {
  const root = mkdtempSync(path.join(tmpdir(), "first-class-verify-prepare-"));
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  mkdirSync(path.join(root, "test"));
  const lookup = "site/data/activity.json";
  writeFileSync(path.join(root, lookup), "pinned\n");
  writeFileSync(path.join(root, "derive.mjs"), `
    import { writeFileSync } from "node:fs";
    writeFileSync("${lookup}", "derived\\n");
    process.exit(${prepareExit});
  `);
  writeFileSync(path.join(root, "test/derived.test.mjs"), `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import test from "node:test";
    test("reads the CI-derived lookup", () => {
      assert.equal(readFileSync("${lookup}", "utf8"), "derived\\n");
    });
  `);
  const registry = {
    verification_preparation: [{ command: ["derive.mjs"], restores: [lookup], reason: "test fixture" }],
    verification: [{ family: "fixture", directory: "test", pattern: ".test.mjs" }],
  };
  return { root, registry, lookup };
}

test("verification re-derives what pull request CI re-derives, then restores the pinned bytes", () => {
  // Regression: pull request CI re-derives the pinned board activity lookup
  // from committed land positions before its unit families run. Verification
  // tested the hydrated bytes instead and failed a census CI would pass.
  // A nested test run inherits the outer runner's context and then reports
  // through it instead of its own exit status; run it as CI would.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const fixture = verificationPreparationFixture();
  try {
    const results = verifyFreshnessTests(fixture.registry, fixture.root, env);
    assert.deepEqual(results, [{ family: "fixture", status: "succeeded" }]);
    assert.equal(readFileSync(path.join(fixture.root, fixture.lookup), "utf8"), "pinned\n");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
  const failing = verificationPreparationFixture(1);
  try {
    const results = verifyFreshnessTests(failing.registry, failing.root, env);
    assert.deepEqual(results.map((row) => [row.family, row.status]), [["fixture", "failed"]]);
    assert.match(results[0].reason, /verification preparation derive\.mjs failed/);
    assert.equal(readFileSync(path.join(failing.root, failing.lookup), "utf8"), "pinned\n");
  } finally {
    rmSync(failing.root, { recursive: true, force: true });
  }
});

test("verification preparation mirrors the derivations CI runs before its unit families", () => {
  const filename = path.join(REPO_ROOT, ".github/workflows/ci.yml");
  const [workflow] = parseWorkflowText(readFileSync(filename, "utf8"), { filename });
  const { steps } = workflow.jobs["unit-family"];
  const lastRestore = steps.findLastIndex((step) => /^\.\/\.github\/actions\/ensure-/.test(step.uses || ""));
  const testsStart = steps.findIndex((step, index) => index > lastRestore && /check_temp_leaks\.mjs snapshot/.test(step.run || ""));
  assert.ok(lastRestore >= 0 && testsStart > lastRestore);
  const ciDerivations = steps.slice(lastRestore + 1, testsStart)
    .filter((step) => /^node tools\//.test(step.run?.trim() || ""))
    .map((step) => ({ name: step.name, run: step.run.trim() }));
  const registry = readRegistry(REPO_ROOT);
  const preparations = registry.verification_preparation || [];
  assert.deepEqual(
    preparations.filter((entry) => entry.ci_step).map((entry) => ({ name: entry.ci_step, run: `node ${entry.command.join(" ")}` })),
    ciDerivations,
  );
  const pinned = pinnedReleasePaths(REPO_ROOT);
  for (const entry of preparations.filter((entry) => entry.ci_step)) {
    for (const restored of entry.restores) assert.ok(pinned.has(restored), `${restored} is a pinned release path`);
  }
  // A preparation that mirrors a CI action runs in the action's position:
  // after the pinned releases it reads are restored and before the derivations.
  const order = preparations.map((entry) => entry.ci_action
    ? steps.findIndex((step) => step.uses === entry.ci_action)
    : steps.findIndex((step) => step.name === entry.ci_step));
  assert.ok(order.every((index) => index >= 0), "every preparation names a CI step");
  assert.deepEqual(order, [...order].sort((left, right) => left - right));
  for (const entry of preparations.filter((entry) => entry.ci_action)) {
    assert.ok(order[preparations.indexOf(entry)] > steps.findIndex((step) => step.uses === "./.github/actions/ensure-contracts-awards-release"));
  }
});

test("verification builds the shared procurement model the way pull request CI does", () => {
  // Regression for the first data pull request after the hold: the hosted run
  // derived committed artifacts from a hydrated procurement release group
  // whose Checkbook vintage was newer than the contracts and awards pin, while
  // pull request CI builds the model from that pin. The comparative signal
  // evaluation fingerprints the whole model, so its reproduction test failed.
  const registry = readRegistry(REPO_ROOT);
  const entry = registry.verification_preparation.find((row) => row.ci_action === "./.github/actions/ensure-procurement-read-model");
  assert.ok(entry, "the procurement model preparation mirrors the CI action");
  const action = readFileSync(path.join(REPO_ROOT, ".github/actions/ensure-procurement-read-model/action.yml"), "utf8");
  // The action rebuilds offline with no arguments when its exact cache misses.
  assert.match(action, new RegExp(`node "\\$source_dir/${entry.command[0].replaceAll(".", "\\.")}"\\n`));
  assert.deepEqual(entry.command, ["tools/build_shared_procurement_read_model.mjs"]);
  const cached = action.split("- name: Restore cached deterministic shared procurement read model")[1].split("key:")[0];
  const cachedPaths = [...cached.matchAll(/\$\{\{ inputs\.source-dir \}\}\/(\S+)/g)].map((match) => match[1]);
  assert.deepEqual(entry.restores, cachedPaths);
  // CI never has a hydrated group's receipt; the builder would follow it.
  assert.deepEqual(entry.sets_aside, [INPUT_RECEIPT_PATH]);
  const comparative = registry.rebuild_sequence.find((step) => step.id === "comparative-evaluation");
  assert.deepEqual(comparative.prepared_like_pull_request_ci, [entry.id]);
});

test("every committed artifact derived from the procurement model is rebuilt from the model pull request CI builds", () => {
  // The nightly refresh of 2026-12-29 hydrated a procurement group whose
  // Checkbook vintage was newer than the checkout's pin. The keyword index,
  // the agency constellation documents and the served coverage snapshot were
  // derived from the group's model, then checked against the model built from
  // the pin: the keyword index advertised 105 procurements the checked model
  // did not serve, and all three check gates failed. Each builder that reads
  // the procurement model must run on the model the checks will read.
  const registry = readRegistry(REPO_ROOT);
  const entry = registry.verification_preparation.find((row) => row.ci_action === "./.github/actions/ensure-procurement-read-model");
  for (const builder of [
    "tools/evaluate_comparative_signals.mjs",
    "tools/build_keyword_search_index.mjs",
    "tools/build_agency_constellation_documents.mjs",
    "tools/build_served_coverage_snapshot.mjs",
    // The data-source graph records each declared artifact's vintage and
    // whether it is materialised, the procurement Browse files included. Built
    // from the group's files on 2026-12-30, it disagreed with the graph its
    // check rebuilt from the pull request CI model.
    "tools/data_source_graph.mjs",
  ]) {
    const step = registry.rebuild_sequence.find((row) => (row.covers || []).includes(builder));
    assert.ok(step, `${builder} is rebuilt by a declared step`);
    assert.deepEqual(step.prepared_like_pull_request_ci, [entry.id], `${step.id} (${builder}) reads the pull request CI model`);
  }
});

function preparedStepFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "first-class-prepared-step-"));
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  mkdirSync(path.join(root, ".artifacts"), { recursive: true });
  writeFileSync(path.join(root, "site/data/model.json"), "group\n");
  writeFileSync(path.join(root, ".artifacts/hydrated.json"), "receipt\n");
  writeFileSync(path.join(root, "build.mjs"), `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    // Like the real builder: a hydrated receipt means "derive from the group".
    const model = existsSync(".artifacts/hydrated.json") ? "group" : "checkout";
    writeFileSync("site/data/model.json", model + "\\n");
    mkdirSync("site/data/model", { recursive: true });
    writeFileSync("site/data/model/shard-000.json", model + "\\n");
  `);
  writeFileSync(path.join(root, "evaluate.mjs"), `
    import { readFileSync, writeFileSync } from "node:fs";
    writeFileSync("site/evaluation.json", readFileSync("site/data/model.json"));
  `);
  const registry = {
    schema: "cityscroll.committed_read_model_rebuild.v1",
    published_paths: [{ path: "site", reason: "test fixture" }],
    not_rebuilt: [],
    verification_preparation: [{
      id: "model",
      command: ["build.mjs"],
      sets_aside: [".artifacts/hydrated.json"],
      restores: ["site/data/model.json", "site/data/model"],
      reason: "test fixture",
    }],
    rebuild_sequence: [
      { id: "evaluate", command: ["evaluate.mjs"], after: [], prepared_like_pull_request_ci: ["model"] },
    ],
  };
  return { root, registry };
}

test("a rebuild step prepared like pull request CI reads the CI model, and the hydrated group comes back", async () => {
  for (const runner of ["serial", "async"]) {
    const { root, registry } = preparedStepFixture();
    try {
      const { results } = runner === "serial"
        ? runRebuildSequence(registry, root, process.env, { isolatePublication: true, releasePins: new Map() })
        : await runRebuildSequenceAsync(registry, root, process.env, { concurrency: 2 });
      assert.deepEqual(results.map((row) => row.status), ["succeeded"]);
      assert.equal(readFileSync(path.join(root, "site/evaluation.json"), "utf8"), "checkout\n");
      assert.equal(readFileSync(path.join(root, "site/data/model.json"), "utf8"), "group\n");
      assert.equal(readFileSync(path.join(root, ".artifacts/hydrated.json"), "utf8"), "receipt\n");
      assert.equal(existsSync(path.join(root, "site/data/model")), false, "a file the preparation added is removed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // Without the declaration the step reads the hydrated group's model.
  const { root, registry } = preparedStepFixture();
  try {
    delete registry.rebuild_sequence[0].prepared_like_pull_request_ci;
    runRebuildSequence(registry, root, process.env);
    assert.equal(readFileSync(path.join(root, "site/evaluation.json"), "utf8"), "group\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function checkGateFixture(receiptBytes) {
  const root = mkdtempSync(path.join(tmpdir(), "first-class-check-gates-"));
  mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  mkdirSync(path.join(root, "tools"), { recursive: true });
  mkdirSync(path.join(root, "site"), { recursive: true });
  writeFileSync(path.join(root, ".github/workflows/ci.yml"), [
    "jobs:",
    "  unit:",
    "    steps:",
    "      - name: Committed receipt freshness",
    "        if: matrix.family == 'static-standards'",
    "        run: node tools/receipt.mjs --check",
    "      - name: Another family",
    "        if: matrix.family == 'site-node'",
    "        run: node tools/other.mjs --check",
    "",
  ].join("\n"));
  writeFileSync(path.join(root, "tools/receipt.mjs"), `
    import { readFileSync } from "node:fs";
    if (readFileSync("site/receipt.json", "utf8") !== readFileSync("site/publication.json", "utf8")) {
      console.error("stale receipt");
      process.exit(1);
    }
  `);
  writeFileSync(path.join(root, "site/publication.json"), "pinned\n");
  writeFileSync(path.join(root, "site/receipt.json"), receiptBytes);
  const registry = {
    gate_workflow: ".github/workflows/ci.yml",
    gate_family: "static-standards",
    verification: [{ family: "static-standards", workflow_check_gates: true }],
  };
  return { root, registry };
}

test("verification runs the static-standards check gates and fails a stale receipt beside pinned bytes", () => {
  // Regression: the rebuild rewrote the agency entity publication receipt from
  // a restamped input while the checkpoint put the pinned publication back.
  // Verification ran only the site-node and Worker families, so the
  // static-standards freshness gate first failed on the data pull request.
  const fresh = checkGateFixture("pinned\n");
  try {
    assert.deepEqual(workflowGateCommands(fresh.root, fresh.registry), [["tools/receipt.mjs", "--check"]]);
    assert.deepEqual(verifyFreshnessTests(fresh.registry, fresh.root, process.env), [{ family: "static-standards", status: "succeeded" }]);
  } finally {
    rmSync(fresh.root, { recursive: true, force: true });
  }
  const stale = checkGateFixture("restamped\n");
  try {
    const [row] = verifyFreshnessTests(stale.registry, stale.root, process.env);
    assert.equal(row.status, "failed");
    assert.match(row.reason, /check gates failed: tools\/receipt\.mjs --check/);
  } finally {
    rmSync(stale.root, { recursive: true, force: true });
  }
});

test("a check gate that needs a shell is refused rather than approximated", () => {
  const { root, registry } = checkGateFixture("pinned\n");
  try {
    writeFileSync(path.join(root, ".github/workflows/ci.yml"), [
      "jobs:",
      "  unit:",
      "    steps:",
      "      - name: Shell gate",
      "        if: matrix.family == 'static-standards'",
      "        run: node tools/receipt.mjs --check --base \"$BASE\"",
      "",
    ].join("\n"));
    assert.throws(() => workflowGateCommands(root, registry), /needs a shell/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the data pull request names rebuild inputs the acquisition step withheld", () => {
  const root = mkdtempSync(path.join(tmpdir(), "first-class-acquisition-hold-"));
  try {
    assert.deepEqual(acquisitionDeferredRebuildInputs(root), []);
    mkdirSync(path.join(root, ".artifacts"));
    writeFileSync(path.join(root, ".artifacts/first-class-refresh-receipt.json"), JSON.stringify({
      deferred_rebuild_inputs: [{ path: "worker/src/data/passport_ei_graph.json", feeds: ["agency-entity-publication"] }],
    }));
    const [row] = acquisitionDeferredRebuildInputs(root);
    assert.equal(row.path, "worker/src/data/passport_ei_graph.json");
    assert.match(row.finding, /withheld rebuild input worker\/src\/data\/passport_ei_graph\.json \(pinned outputs: agency-entity-publication\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("summarizeVerificationFailure extracts failing TAP lines, falls back to tail, and bounds output", () => {
  const tap = [
    "TAP version 13",
    "ok 1 - passes cleanly",
    "not ok 2 - pin matches expected release",
    "  ---",
    "  location: '/repo/test/example.test.mjs:42:1'",
    "  failureType: 'testCodeFailure'",
    "  error: 'AssertionError: expected match'",
    "  ...",
  ].join("\n");
  const extracted = summarizeVerificationFailure(tap, "");
  assert.match(extracted, /not ok 2 - pin matches expected release/);
  assert.match(extracted, /location: '\/repo\/test\/example\.test\.mjs:42:1'/);
  assert.match(extracted, /failureType: 'testCodeFailure'/);
  assert.match(extracted, /AssertionError: expected match/);
  assert.doesNotMatch(extracted, /ok 1 - passes cleanly/);

  const noisy = Array.from({ length: 40 }, (_, i) => `progress line ${i + 1}`).join("\n");
  const fallback = summarizeVerificationFailure(noisy, "");
  assert.doesNotMatch(fallback, /\bprogress line 15\b/);
  assert.match(fallback, /\bprogress line 16\b/);
  assert.match(fallback, /\bprogress line 40\b/);

  const huge = Array.from({ length: 100 }, (_, i) => `not ok ${i} - long failure name`).join("\n");
  const bounded = summarizeVerificationFailure(huge, "", 200);
  assert.ok(bounded.length <= 200);
  assert.match(bounded, /not ok 99 - long failure name/);
});
