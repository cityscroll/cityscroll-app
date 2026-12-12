import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  assertFirstClassRefreshSucceeded,
  buildFirstClassFreshnessReport,
  buildScheduledRefreshPlan,
  discoverFirstClassArtifactPaths,
  discoverFirstClassRoutes,
  orderFirstClassArtifacts,
  productionFreshnessFindings,
  runRefreshCommands,
  scheduledFreshnessEvaluationNow,
  selectedArtifactsForRun,
  validateFirstClassRefreshContracts,
} from "../tools/first_class_refresh.mjs";
import { collectServedVintages, servedVintageOverrides } from "../tools/procurement_group_vintage.mjs";
import { withTempDir, withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import { wallClockISOString } from "./helpers/test_clock.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const canonical = () => JSON.parse(readFileSync(new URL("../site/data/source_contracts.json", import.meta.url), "utf8"));

function artifact(id, path, sourceId = "source-a") {
  return {
    id,
    public_artifact_path: path,
    primary_routes: ["/browse/example/"],
    source_contract_id: sourceId,
    acquisition_command: ["node", "tools/acquire.mjs"],
    owning_builder: "tools/build.mjs",
    builder_command: ["node", "tools/build.mjs"],
    dependent_materializers: ["tools/materialize.mjs"],
    normal_refresh_cadence_hours: 24,
    warning_age_hours: 36,
    hard_maximum_age_hours: 72,
    vintage_fields: ["generated_at"],
    population_fields: ["rows"],
    last_known_good_behavior: "Retain and disclose degraded freshness.",
    resident_stale_behavior: "Render stale, not current.",
    resident_unavailable_behavior: "Render unavailable, never empty.",
    production_evidence_field: `first_class.${id}`,
  };
}

test("canonical registry covers every first-class Browse, primary-document, Now, and contract-panel artifact", () => {
  const registry = canonical();
  assert.deepEqual(validateFirstClassRefreshContracts(registry, { root: ROOT }), []);
  const declared = new Set(registry.first_class_artifacts.map((row) => row.public_artifact_path));
  for (const path of discoverFirstClassArtifactPaths(ROOT)) assert.ok(declared.has(path), path);
  const declaredRoutes = new Set(registry.first_class_artifacts.flatMap((row) => row.primary_routes));
  for (const route of discoverFirstClassRoutes()) assert.ok(declaredRoutes.has(route), route);
  for (const path of [
    "site/data/analytics_registered_contracts.json",
    "site/data/analytics_payments.json",
    "site/data/analytics_performance_evidence.json",
    "site/data/people_organizations_read_model.json",
    "site/data/land_default_ulurp.json",
    "site/data/rules_domain_observations.json",
    "site/data/shared_meeting_read_model.json",
    "site/data/staffing_exams.json",
    "site/data/property_resident_snapshot.json",
    "site/data/money_default_open.json",
    "site/data/official_cfb_influence_lookup.json",
  ]) assert.ok(declared.has(path), path);
  // Every scheduled dataset states how it is acquired, which of its own fields
  // dates it, and when it stops being servable. A dataset registered without
  // one of those three is registered in name only.
  for (const row of registry.first_class_artifacts) {
    assert.ok(row.acquisition_command.length >= 2, `${row.id} must declare an acquisition command`);
    assert.ok(row.vintage_fields.length, `${row.id} must declare a vintage field`);
    assert.ok(row.warning_age_hours > 0, `${row.id} must declare a warning age`);
    assert.ok(row.hard_maximum_age_hours >= row.warning_age_hours, `${row.id} must declare a hard maximum age`);
  }
});

test("adding a first-class dataPath without cadence, builder, and maximum-age policy fails completeness", () => {
  const registry = canonical();
  const errors = validateFirstClassRefreshContracts(registry, {
    root: ROOT,
    discoveredPaths: [...discoverFirstClassArtifactPaths(ROOT), "site/data/new_primary_surface.json"],
  });
  assert.match(errors.join("\n"), /new_primary_surface\.json: first-class artifact lacks a refresh contract/);
  const broken = structuredClone(registry);
  delete broken.first_class_artifacts[0].hard_maximum_age_hours;
  delete broken.first_class_artifacts[0].builder_command;
  assert.match(validateFirstClassRefreshContracts(broken, { root: ROOT }).join("\n"), /builder_command|hard_maximum_age_hours/);
  const uncoveredRoute = validateFirstClassRefreshContracts(registry, {
    root: ROOT,
    discoveredRoutes: [...discoverFirstClassRoutes(), "/browse/new-primary/"],
  });
  assert.match(uncoveredRoute.join("\n"), /new-primary.*primary route lacks a refresh contract/);
  const overAge = structuredClone(registry);
  overAge.first_class_artifacts.find((row) => row.id === "contracts-performance-evidence").hard_maximum_age_hours = 2000;
  assert.match(validateFirstClassRefreshContracts(overAge, { root: ROOT }).join("\n"), /exceeds the source contract serving limit/);
});

test("an input-requiring builder cannot be registered as its own acquisition", () => {
  const registry = canonical();
  const pdc = registry.first_class_artifacts.find((row) => row.id === "pdc-calendar");
  pdc.acquisition_command = [...pdc.builder_command];
  const errors = validateFirstClassRefreshContracts(registry, { root: ROOT });
  assert.match(errors.join("\n"), /input-requiring builder cannot masquerade as its acquisition command/);
});

test("scheduled plan groups by cadence and orders acquisition before owning builders and dependents", () => {
  const plan = buildScheduledRefreshPlan(canonical());
  assert.deepEqual(plan.groups.map((group) => group.cadence_hours), [24, 168, 336, 720]);
  for (const group of plan.groups) {
    assert.deepEqual(group.stages.map((stage) => stage.kind), ["acquisition", "owning-builder", "dependent-materializer"]);
    assert.deepEqual(group.stages.map((stage) => stage.order), [1, 2, 3]);
  }
});

test("shared meetings wait for the upcoming Council snapshot in the same cadence group", () => {
  const registry = canonical();
  const errors = validateFirstClassRefreshContracts(registry, { root: ROOT });
  assert.deepEqual(errors, []);
  const ordered = orderFirstClassArtifacts(registry.first_class_artifacts);
  const upcoming = ordered.findIndex((row) => row.id === "upcoming-council-meetings");
  const shared = ordered.findIndex((row) => row.id === "shared-meetings");
  assert.ok(upcoming >= 0 && shared > upcoming);
  const daily = buildScheduledRefreshPlan(registry).groups.find((group) => group.cadence_hours === 24);
  assert.ok(daily.artifacts.indexOf("site/data/upcoming_council_meetings.json")
    < daily.artifacts.indexOf("site/data/shared_meeting_read_model.json"));
});

test("refresh execution completes acquisitions before rebuilding affected artifacts", () => {
  const calls = [];
  const registry = {
    first_class_artifacts: [
      artifact("one", "site/data/one.json"),
      { ...artifact("two", "site/data/two.json"), acquisition_command: ["node", "tools/acquire-two.mjs"] },
    ],
  };
  const receipt = runRefreshCommands(registry, {
    root: "/fixture",
    now: "2026-09-04T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn(command, args) { calls.push([command, args[0]]); return { status: 0 }; },
  });
  assert.equal(receipt.status, "succeeded");
  assert.deepEqual(calls.map((call) => call[1]), [
    "/fixture/tools/acquire.mjs",
    "/fixture/tools/acquire-two.mjs",
    "/fixture/tools/build.mjs",
    "/fixture/tools/materialize.mjs",
  ]);
  assert.deepEqual(receipt.commands.map((row) => row.kind), [
    "acquisition", "acquisition", "owning-builder", "dependent-materializer",
  ]);
});

test("scheduled payment acquisition requests a new population instead of reusing the shared cache", () => {
  const payment = canonical().first_class_artifacts.find((row) => row.id === "contracts-payments");
  const calls = [];
  const receipt = runRefreshCommands({ first_class_artifacts: [payment] }, {
    root: "/fixture",
    now: "2026-10-10T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn(command, args) { calls.push([command, ...args]); return { status: 0 }; },
  });
  assert.equal(receipt.status, "succeeded");
  assert.deepEqual(calls[0], [process.execPath, "/fixture/warehouse/scripts/checkbook_payment_population.mjs", "--refresh"]);
});

test("failed acquisition preserves last-known-good output and does not block unrelated builders", () => {
  const calls = [];
  const registry = {
    first_class_artifacts: [
      artifact("failed", "site/data/failed.json", "failed-source"),
      {
        ...artifact("healthy", "site/data/healthy.json", "healthy-source"),
        acquisition_command: ["node", "tools/acquire-healthy.mjs"],
        owning_builder: "tools/build-healthy.mjs",
        builder_command: ["node", "tools/build-healthy.mjs"],
      },
    ],
  };
  const receipt = runRefreshCommands(registry, {
    root: "/fixture",
    now: "2026-09-04T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn(command, args) {
      calls.push([command, args[0]]);
      return { status: args[0].endsWith("/acquire.mjs") ? 1 : 0 };
    },
  });
  assert.equal(receipt.status, "partial");
  assert.deepEqual(calls.map((call) => call[1]), [
    "/fixture/tools/acquire.mjs",
    "/fixture/tools/acquire-healthy.mjs",
    "/fixture/tools/build-healthy.mjs",
    "/fixture/tools/materialize.mjs",
  ]);
  assert.equal(receipt.commands.find((row) => row.command[1] === "tools/build.mjs")?.status, "skipped");
  assert.equal(receipt.commands.find((row) => row.command[1] === "tools/materialize.mjs")?.status, "succeeded");
});

test("required hosted acquisition failures fail the scheduled refresh after preserving last-known-good", () => {
  const required = { ...artifact("required", "site/data/required.json"), hosted_refresh_required: true };
  const receipt = runRefreshCommands({ first_class_artifacts: [required] }, {
    root: "/fixture",
    now: "2026-09-04T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn() { return { status: 1 }; },
  });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.commands.find((row) => row.kind === "owning-builder")?.status, "skipped");
  assert.throws(() => assertFirstClassRefreshSucceeded(receipt), /required hosted first-class refresh failed/);
});

test("required hosted parsing failures fail the scheduled refresh", () => {
  const required = { ...artifact("required", "site/data/required.json"), hosted_refresh_required: true };
  let calls = 0;
  const receipt = runRefreshCommands({ first_class_artifacts: [required] }, {
    root: "/fixture",
    now: "2026-09-04T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn() { calls += 1; return { status: calls === 1 ? 0 : 1 }; },
  });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.commands.find((row) => row.kind === "owning-builder")?.status, "failed");
  assert.throws(() => assertFirstClassRefreshSucceeded(receipt), /required hosted first-class refresh failed/);
});

test("the hosted rail skips artifacts that declare hosted_refresh_required false; the default rail still runs them", () => {
  const required = { ...artifact("required", "site/data/required.json"), hosted_refresh_required: true };
  const refused = {
    ...artifact("refused", "site/data/refused.json", "refused-source"),
    acquisition_command: ["node", "tools/acquire-refused.mjs"],
    owning_builder: "tools/build-refused.mjs",
    builder_command: ["node", "tools/build-refused.mjs"],
    dependent_materializers: ["tools/materialize-refused.mjs"],
    hosted_refresh_required: false,
  };
  const calls = [];
  const hosted = runRefreshCommands({ first_class_artifacts: [required, refused] }, {
    root: "/fixture",
    now: "2026-11-25T12:00:00.000Z",
    all: true,
    rail: "hosted",
    stdio: "pipe",
    spawn(command, args) { calls.push(args[0]); return { status: 0 }; },
  });
  // Only the hosted-required artifact's acquisition, builder, and dependent
  // materializer run; the refused-source acquisition is never attempted.
  assert.deepEqual(calls, [
    "/fixture/tools/acquire.mjs",
    "/fixture/tools/build.mjs",
    "/fixture/tools/materialize.mjs",
  ]);
  assert.equal(hosted.status, "succeeded");
  const skipped = hosted.commands.find((row) => row.artifact_paths.includes("site/data/refused.json"));
  assert.equal(skipped.kind, "acquisition");
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.reason, /hosted_refresh_required: false/);
  assert.match(skipped.reason, /warehouse-backed refresh rail/);

  // The warehouse-backed refresh rail runs the same tool without a rail, so
  // the refused-egress artifact is still acquired and built there.
  const warehouse = runRefreshCommands({ first_class_artifacts: [refused] }, {
    root: "/fixture",
    now: "2026-11-25T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn() { return { status: 0 }; },
  });
  assert.equal(warehouse.status, "succeeded");
  assert.equal(warehouse.commands.find((row) => row.kind === "acquisition")?.status, "succeeded");
  assert.equal(warehouse.commands.find((row) => row.kind === "owning-builder")?.status, "succeeded");

  // A rail the tool does not know is a configuration error, never a silent run.
  assert.throws(() => runRefreshCommands({ first_class_artifacts: [refused] }, {
    root: "/fixture",
    now: "2026-11-25T12:00:00.000Z",
    all: true,
    rail: "express",
    stdio: "pipe",
    spawn() { return { status: 0 }; },
  }), /unknown first-class refresh rail/);
});

test("fresh, genuinely empty, degraded LKG, stale, and unavailable remain distinct", async () => {
  await withTempDir("first-class", async (root) => {
    const definitions = [
      artifact("fresh", "site/data/fresh.json", "fresh-source"),
      artifact("empty", "site/data/empty.json", "empty-source"),
      artifact("degraded", "site/data/degraded.json", "degraded-source"),
      { ...artifact("stale", "site/data/stale.json", "stale-source"), vintage_fields: ["source_as_of", "generated_at"] },
      artifact("unavailable", "site/data/unavailable.json", "unavailable-source"),
    ];
    const write = (path, value) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    write(definitions[0].public_artifact_path, { generated_at: "2026-09-04T11:00:00.000Z", rows: [{}] });
    write(definitions[1].public_artifact_path, { generated_at: "2026-09-04T11:00:00.000Z", rows: [] });
    write(definitions[2].public_artifact_path, { generated_at: "2026-09-03T00:00:00.000Z", rows: [{}] });
    write(definitions[3].public_artifact_path, {
      source_as_of: "2026-08-01T00:00:00.000Z",
      generated_at: "2026-09-04T11:00:00.000Z",
      rows: [],
    });
    const report = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, {
      root,
      now: "2026-09-04T12:00:00.000Z",
      deploymentIdentity: "release-1",
      observations: { observations: [
        { source_id: "fresh-source", health: { status: "Healthy" } },
        { source_id: "empty-source", health: { status: "Healthy" } },
        { source_id: "degraded-source", health: { status: "Source-unavailable" } },
      ] },
    });
    assert.deepEqual(Object.fromEntries(report.surfaces.map((row) => [row.id, row.freshness_state])), {
      degraded: "degraded",
      empty: "fresh_empty",
      fresh: "fresh",
      stale: "stale",
      unavailable: "unavailable",
    });
    assert.equal(report.surfaces.find((row) => row.id === "empty").complete_for_empty_claim, true);
    assert.equal(report.surfaces.find((row) => row.id === "unavailable").population_state, "unknown");
    assert.deepEqual(productionFreshnessFindings(report).map((row) => row.split(":")[0]), [
      "site/data/stale.json",
      "site/data/unavailable.json",
    ]);
    assert.equal(report.status, "blocked");
    assert.equal(report.deployment_identity, "release-1");
    assert.ok(report.surfaces.every((row) => row.public_artifact_path && row.source_vintage !== undefined && row.owning_builder));
    assert.ok(report.surfaces.every((row) => row.production_freshness_gate === "block"));
  });
});

test("report_only production_freshness_gate keeps a stale surface visible without failing the production gate", async () => {
  const registry = canonical();
  const bsa = registry.first_class_artifacts.find((row) => row.id === "bsa-calendar");
  assert.equal(bsa.production_freshness_gate, "report_only");
  const upcomingCouncil = registry.first_class_artifacts.find((row) => row.id === "upcoming-council-meetings");
  assert.notEqual(upcomingCouncil.production_freshness_gate, "report_only");

  await withTempDir("report-only-gate", async (root) => {
    const write = (path, value) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    const blocking = artifact("blocking-stale", "site/data/blocking.json");
    const reported = {
      ...artifact("reported-stale", "site/data/reported.json"),
      production_freshness_gate: "report_only",
      hard_maximum_age_hours: 24,
      warning_age_hours: 12,
    };
    write(blocking.public_artifact_path, { generated_at: "2026-08-01T00:00:00.000Z", rows: [{}] });
    write(reported.public_artifact_path, { generated_at: "2026-08-01T00:00:00.000Z", rows: [{}] });
    const withBlocking = buildFirstClassFreshnessReport(
      { first_class_artifacts: [blocking, reported] },
      { root, now: "2026-09-16T00:00:00.000Z" },
    );
    assert.equal(withBlocking.surfaces.find((row) => row.id === "reported-stale").freshness_state, "stale");
    assert.equal(withBlocking.surfaces.find((row) => row.id === "reported-stale").production_freshness_gate, "report_only");
    assert.equal(withBlocking.status, "blocked");
    assert.deepEqual(productionFreshnessFindings(withBlocking).map((row) => row.split(":")[0]), [
      "site/data/blocking.json",
    ]);

    const reportOnly = buildFirstClassFreshnessReport(
      { first_class_artifacts: [reported] },
      { root, now: "2026-09-16T00:00:00.000Z" },
    );
    assert.equal(reportOnly.surfaces[0].freshness_state, "stale");
    assert.equal(reportOnly.status, "degraded");
    assert.deepEqual(productionFreshnessFindings(reportOnly), []);
  });

  const invalid = structuredClone(registry);
  invalid.first_class_artifacts.find((row) => row.id === "bsa-calendar").production_freshness_gate = "ignore";
  assert.match(validateFirstClassRefreshContracts(invalid, { root: ROOT }).join("\n"), /production_freshness_gate/);
});

test("rules-semantic-lane freshness is measured from the daily rules snapshot vintage, not the bounded research corpus date", async () => {
  const registry = canonical();
  const rulesSemanticLane = registry.first_class_artifacts.find((row) => row.id === "rules-semantic-lane");
  assert.deepEqual(rulesSemanticLane.vintage_fields, ["rules_snapshot_observed_at"]);

  await withTempDir("rules-semantic-lane", async (root) => {
    const write = (value) => {
      const target = join(root, rulesSemanticLane.public_artifact_path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    const now = "2026-09-04T12:00:00.000Z";
    const definitions = [rulesSemanticLane];

    write({ rules_snapshot_observed_at: "2026-09-04T06:00:00.000Z", corpus_observed_on: "2026-08-04", candidate_count: 2, candidates: [{}, {}] });
    const fresh = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");

    write({ rules_snapshot_observed_at: "2026-08-04T06:00:00.000Z", corpus_observed_on: "2026-08-04", candidate_count: 2, candidates: [{}, {}] });
    const stale = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(stale.surfaces[0].freshness_state, "stale");
  });
});

test("staffing-exams freshness is measured from the acquisition's own retrieval vintage, not the eligible-list establishment date", async () => {
  const registry = canonical();
  const staffingExams = registry.first_class_artifacts.find((row) => row.id === "staffing-exams");
  assert.deepEqual(staffingExams.vintage_fields, ["sources_retrieved_as_of"]);

  await withTempDir("staffing-exams", async (root) => {
    const write = (value) => {
      const target = join(root, staffingExams.public_artifact_path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    const now = "2026-09-05T12:00:00.000Z";
    const definitions = [staffingExams];
    // DCAS last established an eligible list on 2026-08-26 in every case below: the
    // upstream publication clock is held fixed so only the retrieval vintage varies.
    const upstream = {
      data_current_as_of: "2026-08-26",
      list_current_as_of: "2026-08-26",
      open_window_as_of: "2026-09-05",
      exams: [{}, {}],
    };

    write({ ...upstream, sources_retrieved_as_of: "2026-09-05" });
    const fresh = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");
    assert.equal(fresh.surfaces[0].source_vintage, "2026-09-05T00:00:00.000Z");

    write({ ...upstream, sources_retrieved_as_of: "2026-07-20" });
    const stale = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(stale.surfaces[0].freshness_state, "stale");
  });
});

test("official-cfb-influence freshness is measured from the scheduled check, not the publisher's own filing clock", async () => {
  const registry = canonical();
  const cfb = registry.first_class_artifacts.find((row) => row.id === "official-cfb-influence");
  assert.deepEqual(cfb.vintage_fields, ["checked_at", "retrieved_at"]);
  assert.deepEqual(cfb.acquisition_command, ["node", "tools/acquire_official_cfb_influence.mjs"]);
  assert.equal(cfb.normal_refresh_cadence_hours, 168);

  await withTempDir("official-cfb-influence", async (root) => {
    const write = (value) => {
      const target = join(root, cfb.public_artifact_path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    const now = "2026-09-07T12:00:00.000Z";
    const definitions = [cfb];
    // The Campaign Finance Board has filed nothing since 2025-12-19 in every
    // case below. A publisher that is quiet by design must not read as a
    // dataset nobody is watching, so only the check clock varies.
    const upstream = {
      publisher_updated_at: "2025-12-19T15:24:13.000Z",
      retrieved_at: "2026-09-01T00:00:00.000Z",
      edge_count: 1398,
    };

    write({ ...upstream, checked_at: "2026-09-07T06:00:00.000Z" });
    const fresh = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");
    assert.equal(fresh.surfaces[0].source_vintage, "2026-09-07T06:00:00.000Z");

    write({ ...upstream, checked_at: "2026-07-01T06:00:00.000Z" });
    const unchecked = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(unchecked.surfaces[0].freshness_state, "stale");
  });
});

test("open-notice document listings go stale past 36 hours on the artifact's own observation stamp", async () => {
  const registry = canonical();
  const listing = registry.first_class_artifacts.find((row) => row.id === "open-notice-document-listings");
  assert.equal(listing.public_artifact_path, "site/data/open_notice_document_listings.json");
  assert.equal(listing.normal_refresh_cadence_hours, 24);
  assert.equal(listing.warning_age_hours, 24);
  assert.equal(listing.hard_maximum_age_hours, 36);
  assert.deepEqual(listing.vintage_fields, ["observed_at", "as_of"]);
  assert.equal(listing.hosted_refresh_required, false);

  await withTempDir("open-notice-document-listings", async (root) => {
    const r2Registry = { datasets: [{ dataset_id: listing.id, git_commit: false, paths: [listing.public_artifact_path] }] };
    const report = async (value, plane = "r2") => {
      const body = JSON.stringify(value);
      const { overrides } = await collectServedVintages({
        r2Registry,
        sourceContracts: registry,
        fetchImpl: async () => new Response(body, { headers: {
          etag: `W/"${createHash("sha256").update(body).digest("hex")}"`,
          "x-cityscroll-data-plane": plane,
          "x-cityscroll-data-release": `${listing.id}@test-release`,
        } }),
      });
      return buildFirstClassFreshnessReport({ first_class_artifacts: [listing] }, {
        root, now, servedVintages: overrides,
      });
    };
    const now = "2026-11-25T12:00:00.000Z";
    // The artifact's staleness clock is its own observed_at (when the measure
    // ran), with the open list's publisher day as the fallback vintage.
    const upstream = {
      schema: "cityscroll.open_notice_document_listings.v1",
      state: "measured",
      as_of: "2026-11-24",
      open_notices: 3,
      notices: [{}, {}, {}],
    };

    const fresh = await report({ ...upstream, observed_at: "2026-11-25T06:40:00.000Z" });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");
    assert.equal(fresh.surfaces[0].source_vintage, "2026-11-25T06:40:00.000Z");
    assert.deepEqual(productionFreshnessFindings(fresh), []);

    // Just inside the 36-hour hard maximum the deploy gate still accepts it.
    const inside = await report({ ...upstream, observed_at: "2026-11-24T00:30:00.000Z" });
    assert.equal(inside.surfaces[0].freshness_state, "degraded");
    assert.deepEqual(productionFreshnessFindings(inside), []);

    // Past 36 hours the artifact is stale and the production gate blocks.
    const stale = await report({ ...upstream, observed_at: "2026-11-23T23:59:00.000Z" });
    assert.equal(stale.surfaces[0].freshness_state, "stale");
    assert.equal(productionFreshnessFindings(stale).length, 1);
    assert.match(productionFreshnessFindings(stale)[0], /open_notice_document_listings\.json: stale/);

    // Without the observation stamp the publisher day is the vintage, so a
    // day-old list is still inside the rule.
    const fallback = await report({ schema: upstream.schema, state: upstream.state, as_of: "2026-11-24", open_notices: 3, notices: [{}, {}, {}] });
    assert.equal(fallback.surfaces[0].source_vintage, "2026-11-24T00:00:00.000Z");
    assert.equal(fallback.surfaces[0].freshness_state, "degraded");

    const target = join(root, listing.public_artifact_path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ ...upstream, observed_at: now }));
    const pages = await report({ ...upstream, observed_at: now }, "pages");
    assert.equal(pages.surfaces[0].freshness_state, "unavailable");
    assert.match(productionFreshnessFindings(pages)[0], /unavailable/);
  });
});

test("open-notice document listings are skipped on the hosted rail and refreshed by the warehouse-backed rail", () => {
  const registry = canonical();
  const listings = registry.first_class_artifacts.find((row) => row.id === "open-notice-document-listings");
  assert.equal(listings.hosted_refresh_required, false);
  const hosted = runRefreshCommands({ first_class_artifacts: [listings] }, {
    root: "/fixture",
    now: "2026-11-25T12:00:00.000Z",
    all: true,
    rail: "hosted",
    stdio: "pipe",
    spawn() { throw new Error("the hosted rail must not attempt the listings acquisition"); },
  });
  assert.equal(hosted.status, "succeeded");
  const skipped = hosted.commands.find((row) => row.artifact_paths.includes("site/data/open_notice_document_listings.json"));
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.reason, /warehouse-backed refresh rail/);
  assert.equal(hosted.commands.find((row) => row.kind === "owning-builder"), undefined);

  // The open-solicitation population keeps its hosted acquisition: its PASSPort
  // commodity read degrades through its own coverage record instead of
  // switching rails, so it must not declare itself off the hosted rail.
  const population = registry.first_class_artifacts.find((row) => row.id === "contracts-open-population");
  assert.notEqual(population.hosted_refresh_required, false);

  // Every hosted acquisition surface passes the hosted rail, and the
  // warehouse-backed rail keeps the full default selection.
  const workflow = readFileSync(new URL("../.github/workflows/first-class-refresh.yml", import.meta.url), "utf8");
  assert.match(workflow, /first_class_refresh\.mjs "\$mode" --rail hosted/);
  const build = readFileSync(new URL("../tools/build_cloudflare_pages.mjs", import.meta.url), "utf8");
  assert.match(build, /"--run-due",\s*\n\s*"--rail", "hosted",/);
  const warehouseRail = readFileSync(new URL("../ops/first-class-refresh/run-warehouse-refresh.sh", import.meta.url), "utf8");
  assert.match(warehouseRail, /node tools\/first_class_refresh\.mjs --run-due/);
  assert.doesNotMatch(warehouseRail, /--rail/);
});

test("sharded shared meeting index still counts population through rows", async () => {
  // The published catalog keeps rows in shards; a bare JSON.parse of the index
  // leaves population_fields=["rows"] null and falsely marks a current vintage
  // stale. The freshness reader must follow shards before measuring population.
  await withTempDir("shared-meeting-shard-freshness", async (root) => {
    const write = (path, value) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
    };
    const definition = {
      ...artifact("shared-meetings", "site/data/shared_meeting_read_model.json", "city-record"),
      hard_maximum_age_hours: 168,
      warning_age_hours: 48,
      vintage_fields: ["sources.city_record.generated_at", "generated_at"],
      population_fields: ["rows"],
    };
    write("site/data/shared_meeting_read_model/shard-000.json", {
      schema: "cityscroll.shared_meeting_read_model_shard.v1",
      version: 1,
      shard_id: "shard-000",
      rows: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
    });
    write(definition.public_artifact_path, {
      schema: "cityscroll.shared_meeting_read_model.v1",
      version: 1,
      generated_at: "2026-09-04T11:00:00.000Z",
      representation: "sharded",
      shard_schema: "cityscroll.shared_meeting_read_model_shard.v1",
      row_count: 3,
      shards: [{ path: "shared_meeting_read_model/shard-000.json", bytes: 200, row_count: 3 }],
      sources: { city_record: { generated_at: "2026-09-04T10:00:00.000Z" } },
    });

    const report = buildFirstClassFreshnessReport(
      { first_class_artifacts: [definition] },
      { root, now: "2026-09-04T12:00:00.000Z" },
    );
    const surface = report.surfaces[0];
    assert.equal(surface.population_count, 3);
    assert.equal(surface.population_state, "populated");
    assert.equal(surface.freshness_state, "fresh");
    assert.deepEqual(productionFreshnessFindings(report), []);
  });
});

test("a served vintage keeps a release-group artifact fresh when the tracked copy is old", () => {
  withTempDirSync("served-vintage", (root) => {
    const definition = artifact("contracts-award-links", "site/data/money_award_links.json");
    definition.hard_maximum_age_hours = 36;
    definition.warning_age_hours = 24;
    definition.population_fields = ["links"];
    const file = join(root, definition.public_artifact_path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ generated_at: "2026-01-01T00:00:00.000Z", links: [1] }));
    const now = "2026-12-10T12:00:00.000Z";
    const registry = { first_class_artifacts: [definition] };
    const stale = buildFirstClassFreshnessReport(registry, { root, now });
    assert.equal(stale.surfaces[0].freshness_state, "stale");
    const fresh = buildFirstClassFreshnessReport(registry, {
      root,
      now,
      servedVintages: { "contracts-award-links": "2026-12-10T05:00:00.000Z" },
    });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");
    assert.equal(fresh.surfaces[0].source_vintage, "2026-12-10T05:00:00.000Z");
    assert.equal(fresh.surfaces[0].population_count, 1);
    writeFileSync(file, "not json");
    const unreadable = buildFirstClassFreshnessReport(registry, {
      root,
      now,
      servedVintages: { "contracts-award-links": "2026-12-10T05:00:00.000Z" },
    });
    assert.equal(unreadable.surfaces[0].freshness_state, "unavailable");
    assert.equal(unreadable.surfaces[0].population_count, null);
  });
});

test("served vintage overrides use only retired release-group members and never fetch when none are retired", async () => {
  const registry = {
    release_groups: {
      procurement: {
        members: [
          { dataset_id: "money-award-links", source_policy_id: "contracts-award-links" },
          { dataset_id: "shared-procurement-read-model", source_policy_id: "contracts-procurement-rows" },
        ],
      },
    },
    datasets: [
      { dataset_id: "money-award-links", git_commit: false },
      { dataset_id: "shared-procurement-read-model", git_commit: false },
      { dataset_id: "open-notice-document-listings", git_commit: true },
    ],
  };
  const view = {
    members: [
      { dataset_id: "money-award-links", observed_at: "2026-12-10T05:47:41.000Z" },
      { dataset_id: "shared-procurement-read-model", observed_at: "2026-12-10T05:47:00.000Z" },
      { dataset_id: "open-notice-document-listings", observed_at: "2026-12-10T05:47:41.000Z" },
      { dataset_id: "money-award-links", observed_at: "not-a-time" },
    ],
  };
  assert.deepEqual(servedVintageOverrides(view, registry), {
    "contracts-award-links": "2026-12-10T05:47:41.000Z",
    "contracts-procurement-rows": "2026-12-10T05:47:00.000Z",
  });
  const calls = [];
  const quiet = await collectServedVintages({
    r2Registry: { datasets: [{ dataset_id: "kept", git_commit: true }], release_groups: {} },
    fetchImpl: async () => { calls.push("fetch"); throw new Error("no network"); },
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(quiet.overrides, {});
  const failed = await collectServedVintages({
    r2Registry: registry,
    fetchImpl: async () => { throw new Error("unreachable"); },
  });
  assert.equal(failed.fetched, false);
  assert.deepEqual(failed.overrides, {});
  const fetched = await collectServedVintages({
    r2Registry: registry,
    origin: "https://api.cityscroll.org",
    fetchImpl: async (url) => {
      calls.push(url);
      if (String(url).endsWith("/head.json")) {
        return { ok: true, json: async () => ({ group_id: "g1", descriptor_path: "/data/releases/procurement/g1/descriptor.json" }) };
      }
      return { ok: true, json: async () => view };
    },
  });
  assert.equal(fetched.fetched, true);
  assert.equal(fetched.overrides["contracts-award-links"], "2026-12-10T05:47:41.000Z");
  assert.ok(calls.some((url) => String(url).endsWith("/head.json")));
});

test("production build emits and retains the first-class freshness proof", () => {
  const build = readFileSync(new URL("../tools/build_cloudflare_pages.mjs", import.meta.url), "utf8");
  assert.match(build, /first_class_refresh\.mjs/);
  assert.match(build, /--run-due/);
  assert.match(build, /--check-production/);
  assert.match(build, /procurement_group_vintage\.mjs/);
  assert.match(build, /--served-vintages/);
  assert.match(build, /mergeResidentSnapshotRefreshEvidence/);
  const workflow = readFileSync(new URL("../.github/workflows/deploy-cloudflare-pages.yml", import.meta.url), "utf8");
  assert.match(workflow, /first-class-refresh-plan\.json/);
  assert.match(workflow, /first-class-refresh-receipt\.json/);
  assert.match(workflow, /first_class_freshness_report\.json/);
  assert.match(workflow, /first_class_live_smoke\.mjs/);
});

// Every committed derived artifact whose CI or test suite asserts it is reproducible from
// current first-class data must be regenerated by the scheduled refresh, or that assertion
// will fail whenever the refresh advances the underlying data without regenerating it.
// Add new entries here (generator, plus the source data it derives from) whenever a new
// committed-and-checked derived artifact is introduced.
const COMMITTED_DERIVED_ARTIFACTS_WITH_FRESHNESS_ASSERTIONS = [
  {
    artifact: "worker/src/data/keyword_search_index_shards/",
    generator: "tools/build_keyword_search_index.mjs",
  },
  {
    artifact: "site/data/land_project_map_points_receipt.json",
    generator: "tools/build_land_project_map_points.mjs",
  },
  {
    artifact: "worker/artifacts/capability-spine/remote-mcp.json",
    generator: "worker/scripts/build_remote_mcp_evidence.mjs",
  },
  {
    artifact: "test/fixtures/agency_source_identity_compatibility/snapshot.v1.json",
    generator: "tools/build_agency_source_identity_snapshot.mjs",
  },
  {
    artifact: "site/data/entity_intelligence_lookup.json",
    generator: "tools/build_entity_intelligence.mjs",
  },
  {
    artifact: "site/data/entity_intelligence_lookup.json (project_agency_vendor bundle) and site/data/property_domain_observations.json (entity_refs_all)",
    generator: "tools/build_project_agency_vendor_evidence.mjs",
  },
  {
    artifact: "warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json",
    generator: "tools/check_institution_source_census.mjs",
  },
];

test("the declared materializer graph regenerates every committed derived artifact with a freshness assertion", () => {
  const registry = canonical();
  const declaredCommands = new Set(registry.first_class_artifacts.flatMap((row) => [
    ...row.dependent_materializers,
    row.builder_command.join(" "),
    row.acquisition_command.join(" "),
  ]));
  for (const { artifact: derivedArtifact, generator } of COMMITTED_DERIVED_ARTIFACTS_WITH_FRESHNESS_ASSERTIONS) {
    assert.ok(
      declaredCommands.has(generator) || [...declaredCommands].some((command) => command.startsWith(`node ${generator}`)),
      `${derivedArtifact} has a freshness assertion but ${generator} is not run by the first-class refresh (add it to a dependent_materializers list in site/data/source_contracts.json)`,
    );
  }
});

test("scheduledFreshnessEvaluationNow keeps the wall-clock canary and projects cadence under time-travel", () => {
  const vintage = "2026-11-04T00:00:00.000Z";
  const wallNow = "2026-11-07T12:00:00.000Z";
  const cadenceHours = 24;
  const hardMaximumAgeHours = 720;

  assert.equal(
    scheduledFreshnessEvaluationNow({
      vintage,
      cadenceHours,
      hardMaximumAgeHours,
      wallNow,
      evaluationNow: wallNow,
    }),
    wallNow,
    "ambient evaluation stays on the wall clock",
  );

  const shiftedNow = "2026-12-22T12:00:00.000Z"; // +45d from wallNow
  const projected = scheduledFreshnessEvaluationNow({
    vintage,
    cadenceHours,
    hardMaximumAgeHours,
    wallNow,
    evaluationNow: shiftedNow,
  });
  const projectedAgeHours = (Date.parse(projected) - Date.parse(vintage)) / 3_600_000;
  assert.ok(projectedAgeHours < cadenceHours, `projected age ${projectedAgeHours}h must stay inside cadence`);
  assert.ok(projectedAgeHours < hardMaximumAgeHours);

  const staleWall = "2027-01-15T00:00:00.000Z"; // wall age well past 720h
  assert.equal(
    scheduledFreshnessEvaluationNow({
      vintage,
      cadenceHours,
      hardMaximumAgeHours,
      wallNow: staleWall,
      evaluationNow: "2027-03-01T00:00:00.000Z",
    }),
    staleWall,
    "a wall-stale vintage still evaluates on the wall clock so the canary fails",
  );
});

test("the committed OCP warehouse lookup has not aged past its own hard-maximum freshness", () => {
  // tools/preflight-required-checks.sh never ran this report against the real
  // committed tree — only the Pages build's --check-production step did, so a
  // warehouse snapshot that stopped advancing was invisible locally until a
  // production deploy refused to publish it. ocp-recent-contract-awards is a
  // daily-publishing Socrata source (Open Data "Update Frequency": "Daily"),
  // so a stale vintage here means the warehouse-side refresh did not run, not
  // that the publisher went quiet; see ops/first-class-refresh/README.md for
  // the WH-02 bulk-ingest remedy. Keeping this assertion in the regular test
  // suite surfaces that gap before it reaches a deploy.
  //
  // The warehouse-held scheduled refresh keeps this lookup inside its cadence.
  // Ambient runs still evaluate on the wall clock (real freshness canary).
  // Under CITYSCROLL_TEST_TIME_SHIFT_DAYS, honor that cadence by projecting
  // refreshes when the wall age is still inside the hard maximum — the same
  // contract sibling warehouse serve gates use so time-travel does not treat a
  // frozen commit as aged past a limit the schedule would have kept inside.
  const registry = canonical();
  const definition = registry.first_class_artifacts.find((row) => row.id === "ocp-awards");
  assert.ok(definition, "ocp-awards must remain declared in the first-class registry");
  assert.equal(definition.hard_maximum_age_hours, 720, "ocp-awards hard maximum must stay 720h");
  const wallNow = wallClockISOString();
  const wallReport = buildFirstClassFreshnessReport(registry, {
    root: ROOT,
    now: wallNow,
  });
  const wallSurface = wallReport.surfaces.find((row) => row.id === "ocp-awards");
  assert.ok(wallSurface, "ocp-awards must appear in the freshness report");
  const now = scheduledFreshnessEvaluationNow({
    vintage: wallSurface.source_vintage,
    cadenceHours: definition.normal_refresh_cadence_hours,
    hardMaximumAgeHours: definition.hard_maximum_age_hours,
    wallNow,
    evaluationNow: new Date().toISOString(),
  });
  const report = now === wallNow
    ? wallReport
    : buildFirstClassFreshnessReport(registry, { root: ROOT, now });
  const surface = report.surfaces.find((row) => row.id === "ocp-awards");
  assert.ok(surface, "ocp-awards must appear in the freshness report");
  assert.notEqual(
    surface.freshness_state,
    "stale",
    `${surface.public_artifact_path} is stale (age ${surface.age_hours}h exceeds the ` +
      `${definition.hard_maximum_age_hours}h hard maximum; vintage ${surface.source_vintage}). ` +
      "Refresh it with the WH-02 bulk ingest on a machine holding the warehouse catalog " +
      "(warehouse/scripts/ingest.py --dataset ocp-recent-contract-awards --bulk --ack-large, " +
      "then node tools/build_ocp_warehouse_lookup.mjs) before this reaches a production deploy.",
  );
  assert.notEqual(surface.freshness_state, "unavailable");
});

test("a daily run that starts slightly before the prior vintage's time of day still selects the artifact", () => {
  withTempDirSync("first-class-due", (root) => {
    const daily = { ...artifact("daily", "site/data/daily.json"), normal_refresh_cadence_hours: 24 };
    const weekly = { ...artifact("weekly", "site/data/weekly.json"), normal_refresh_cadence_hours: 168 };
    for (const [path, vintage] of [
      [daily.public_artifact_path, "2026-12-05T12:17:33.204Z"],
      [weekly.public_artifact_path, "2026-12-01T12:17:33.204Z"],
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), JSON.stringify({ generated_at: vintage, rows: [1] }));
    }
    const registry = { first_class_artifacts: [daily, weekly] };
    const ids = (now) => selectedArtifactsForRun(registry, root, now, false).map((row) => row.id);
    // The scheduled run starts about 12:00Z; the prior vintage was stamped at
    // 12:17Z the day before, so its age is just under the 24 h cadence.
    assert.deepEqual(ids("2026-12-06T12:00:00.000Z"), ["daily"]);
    // Well inside the cadence, nothing is due.
    assert.deepEqual(ids("2026-12-05T20:00:00.000Z"), []);
    // A weekly artifact is not pulled forward by a day's slack.
    assert.deepEqual(ids("2026-12-07T12:00:00.000Z"), ["daily"]);
    assert.deepEqual(ids("2026-12-08T12:00:00.000Z"), ["daily", "weekly"]);
  });
});
