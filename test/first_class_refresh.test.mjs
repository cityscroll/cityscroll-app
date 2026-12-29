import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  assertFirstClassRefreshSucceeded,
  buildFirstClassFreshnessReport,
  buildScheduledRefreshPlan,
  discoverFirstClassArtifactPaths,
  discoverFirstClassRoutes,
  orderFirstClassArtifacts,
  productionFreshnessFindings,
  resolveStepTimeoutMs,
  runRefreshCommands,
  scheduledFreshnessEvaluationNow,
  selectedArtifactsForRun,
  validateFirstClassRefreshContracts,
  warehouseRebuildBlockers,
  withWarehouseRebuildInputs,
} from "../tools/first_class_refresh.mjs";
import { collectServedVintages, servedVintageOverrides } from "../tools/procurement_group_vintage.mjs";
import { hostedReleasePins, verifyReleasePins } from "../tools/lib/refresh_publication.mjs";
import { withTempDir, withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import { stepsInvoking, workflowSteps } from "../tools/service_tiers_guard.mjs";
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

test("refresh selection uses the active release vintage even without checkout bytes", () => {
  withTempDirSync("served-release-due", (root) => {
    const sbs = canonical().first_class_artifacts.find(({ id }) => id === "sbs-certified-businesses");
    const registry = { first_class_artifacts: [sbs] };
    const now = "2026-12-22T14:00:00.000Z";
    const served = (vintage) => ({ [sbs.id]: { vintage, population: 11772 } });
    assert.deepEqual(selectedArtifactsForRun(registry, root, now, false, "all", null,
      served("2026-12-21T13:53:11.670Z")), []);
    assert.deepEqual(selectedArtifactsForRun(registry, root, now, false, "all", null,
      served("2026-11-27T13:53:11.670Z")), [sbs]);
    assert.deepEqual(selectedArtifactsForRun(registry, root, now, false), [sbs]);
  });
});

test("listing every artifact in a tier does not launch a producer or write a receipt", () => {
  for (const tier of ["tier1", "tier2"]) {
    const now = "2026-12-15T00:00:00Z";
    // Deny writes and child processes even if the read-only branch regresses.
    const listed = spawnSync(process.execPath, [
      "--permission", "--allow-fs-read=*", join(ROOT, "tools/first_class_refresh.mjs"),
      "--list-due", "--run-all", "--tier", tier, "--now", now,
    ], { encoding: "utf8", cwd: ROOT });
    assert.equal(listed.status, 0, listed.stderr);
    const expected = selectedArtifactsForRun(canonical(), ROOT, now, true, tier);
    const report = JSON.parse(listed.stdout);
    assert.equal(report.tier, tier);
    assert.deepEqual(report.due.map(({ id }) => id), expected.map(({ id }) => id));
  }
});

test("a refresh preview cannot silently bypass a requested check or write", () => {
  for (const flag of ["--check-production", "--write-report", "--run-due", "--write-plan", "--check-registry"]) {
    const result = spawnSync(process.execPath, [
      "--permission", "--allow-fs-read=*", join(ROOT, "tools/first_class_refresh.mjs"),
      "--list-due", flag,
    ], { encoding: "utf8", cwd: ROOT });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /read-only preview/);
  }
});

test("the dataset selector intersects the due list and rejects unknown ids", () => {
  const now = "2026-12-15T00:00:00Z";
  const ids = new Set(["open-notice-document-listings", "open-procurement-documents"]);
  const args = [join(ROOT, "tools/first_class_refresh.mjs"), "--list-due", "--now", now, "--datasets"];
  const result = spawnSync(process.execPath, [...args, [...ids].join(",")], { encoding: "utf8", cwd: ROOT });
  assert.equal(result.status, 0, result.stderr);
  const expected = selectedArtifactsForRun(canonical(), ROOT, now, false).filter(({ id }) => ids.has(id));
  assert.deepEqual(JSON.parse(result.stdout).due.map(({ id }) => id), expected.map(({ id }) => id));
  for (const bad of ["", "unknown-dataset", "open-procurement-documents,"]) {
    const invalid = spawnSync(process.execPath, [...args, bad], { encoding: "utf8", cwd: ROOT });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /unknown first-class refresh dataset/);
  }
});

test("the scoped due graph runs listings before documents and blocks documents when listings fail", () => {
  const registry = canonical();
  const now = "2026-12-15T00:00:00Z";
  const listings = registry.first_class_artifacts.find(({ id }) => id === "open-notice-document-listings");
  const documents = registry.first_class_artifacts.find(({ id }) => id === "open-procurement-documents");
  const evidence = registry.first_class_artifacts.find(({ id }) => id === "contracts-performance-evidence");
  const datasetIds = new Set([documents.id, listings.id, evidence.id]);
  for (const fails of [false, true]) {
    withTempDirSync("selected-refresh", (root) => {
      // A selected but fresh dataset is still excluded. All other due policies
      // are outside the scope, even when their files are absent.
      fixtureJson(root, evidence.public_artifact_path, { generated_at: now });
      const calls = [];
      const receipt = runRefreshCommands(registry, {
        root, now, datasetIds,
        spawn(_executable, [file]) {
          const command = file.slice(root.length + 1);
          calls.push(command);
          return { status: fails && command === listings.owning_builder ? 1 : 0 };
        },
      });
      assert.deepEqual(calls, fails ? [listings.owning_builder] : [
        listings.owning_builder, documents.owning_builder, ...documents.dependent_materializers,
      ]);
      assert.equal(receipt.status, fails ? "partial" : "succeeded");
      assert.equal(receipt.commands.find(({ command }) => command[1] === documents.owning_builder)?.blocked_by,
        fails ? listings.id : undefined);
    });
  }
});

test("Git delivery preserves the pinned primary documents that keyword search reads", () => {
  const primary = "tools/build_primary_documents.mjs";
  const keyword = "tools/build_keyword_search_index.mjs";
  const registry = {
    first_class_artifacts: [{
      ...artifact("council", "site/data/upcoming_council_meetings.json", "council"),
      dependent_materializers: [primary, keyword],
    }],
  };
  for (const preserveTrackedPrimaryDocuments of [false, true]) {
    const materializers = [];
    const receipt = runRefreshCommands(registry, {
      root: "/fixture",
      now: "2026-12-15T00:00:00Z",
      rail: "hosted",
      preserveTrackedPrimaryDocuments,
      spawn(_node, [script, ...args]) {
        if ([primary, keyword].some((materializer) => script === `/fixture/${materializer}`)) {
          materializers.push([script, ...args]);
        }
        return { status: 0 };
      },
    });
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(materializers, [
      [`/fixture/${primary}`, ...(preserveTrackedPrimaryDocuments ? ["--preserve-tracked"] : [])],
      [`/fixture/${keyword}`],
    ]);
  }
});

test("named producer cohorts cannot be narrowed by a tier filter", () => {
  for (const tier of ["tier1", "tier2"]) {
    assert.throws(
      () => runRefreshCommands(canonical(), { artifactIds: ["contracts-registered"], tier }),
      /named producer cohort cannot be combined with a refresh tier/,
    );
  }
});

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

const WAREHOUSE_RUN_AT = "2026-12-14T21:40:02.000Z";
const CHECKBOOK = "warehouse/scripts/checkbook_contracts.mjs";
const HYDRATE = "tools/hydrate_contracts_awards_release.mjs";
const SPINE = "site/data/procurement_spine_sources.json";
const AWARDS = "tools/build_ocp_warehouse_lookup.mjs";
const AWARDS_INPUT = "site/data/ocp_awards_warehouse_lookup.json";
const PAYMENTS = "tools/build_analytical_payments.mjs";
const PAYMENTS_INPUT = "site/data/analytics_payments.json";
const SHARED = "tools/build_shared_procurement_read_model.mjs";
const REBUILD = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/committed-read-models.json"))).rebuild_sequence;
const seed = { generated_at: "2026-12-10T22:24:26.058Z", rows: { passport_contracts: [] }, sources: {} };
const published = {
  generated_at: WAREHOUSE_RUN_AT,
  rows: { ...seed.rows, checkbook_contracts: [{ prime_contract_id: "CT-1" }] },
  sources: { checkbook_contracts: { pulled_at: WAREHOUSE_RUN_AT, population_backed: true } },
};
const REGISTERED = "tools/build_analytical_registered_contracts.mjs";
const HISTORY = "tools/build_agency_procurement_history_by_agency.mjs";
const PERSON_HUB = "tools/build_person_hub.mjs";
const COMMITTEE = "tools/build_committee_graph.mjs";
const STAFFING = "tools/build_staffing_exams.mjs";
const REMOTE_MCP = "worker/scripts/build_remote_mcp_evidence.mjs";
const MEMBERSHIPS_PIN = "tools/hydrate_lookup_tail_release.mjs";
const REGISTERED_INPUT = "site/data/analytics_registered_contracts.json";
const REGISTERED_SHARD = "site/data/analytics_registered_contracts/shard-000.json";
const PERSON_INPUT = "site/data/person_hub_lookup.json";
const EXAMS_INPUT = "site/data/staffing_exams.json";
const MEMBERSHIPS_INPUT = "site/data/official_committee_memberships_lookup.json";

function fixtureJson(root, file, payload) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(payload));
}

function withHostedReleaseFixture(run) {
  withTempDirSync("hosted-release", root => {
    const expected = new Map();
    const directory = join(ROOT, "ops/first-class-refresh");
    const defaultsPath = "site/data/land_default_ulurp.json";
    const defaultsBody = readFileSync(join(ROOT, defaultsPath));
    const defaultsDigest = createHash("sha256").update(defaultsBody).digest("hex");
    const catalogPath = "site/data/land_project_catalog.json";
    const catalogBody = JSON.stringify({
      sources: { defaults: { path: defaultsPath, sha256: defaultsDigest } },
    });
    const catalogDigest = createHash("sha256").update(catalogBody).digest("hex");
    for (const filename of readdirSync(directory).filter(name => name.endsWith("-release-pin.json")).sort()) {
      const pin = JSON.parse(readFileSync(join(directory, filename), "utf8"));
      for (const dataset of pin.datasets) {
        for (const file of dataset.files) {
          if (file.path === catalogPath) {
            file.sha256 = catalogDigest;
            file.bytes = Buffer.byteLength(catalogBody);
          }
          expected.set(file.path, file.sha256);
        }
      }
      fixtureJson(root, join("ops/first-class-refresh", filename), pin);
    }
    fixtureJson(root, catalogPath, JSON.parse(catalogBody));
    mkdirSync(dirname(join(root, defaultsPath)), { recursive: true });
    writeFileSync(join(root, defaultsPath), defaultsBody);
    run({ root, expected, catalogPath, catalogBody, defaultsPath, defaultsDigest });
  });
}

// Run the real dataset selector and digest verifier with no network access.
function pinnedInputs(root, datasets, mode = "verified") {
  const objects = new Map();
  fixtureJson(root, "ops/first-class-refresh/contracts-awards-release-pin.json", {
    schema: "cityscroll.contracts_awards_release_pin.v1",
    origin: "https://fixture.invalid",
    datasets: Object.entries(datasets).map(([dataset_id, entries]) => ({
      dataset_id, release_id: "fixture-release",
      files: Object.entries(entries).map(([path, payload]) => {
        const body = JSON.stringify(payload);
        const sha256 = createHash("sha256").update(body).digest("hex");
        objects.set(`/data/objects/${sha256}`, body);
        return { path, sha256, bytes: Buffer.byteLength(body) };
      }),
    })),
  });
  const preload = join(root, "mock-release.mjs");
  writeFileSync(preload, `
    const objects = new Map(${JSON.stringify([...objects])});
    globalThis.fetch = async (url) => {
      const body = objects.get(new URL(url).pathname);
      if (!body || ${mode === "unavailable"}) return new Response(null, { status: 404 });
      return new Response(${mode === "corrupt"} ? "!" + body.slice(1) : body, {
        headers: { "x-cityscroll-data-plane": "r2" },
      });
    };
  `);
  return (executable, [file, ...args]) => {
    assert.equal(file, join(root, HYDRATE));
    // Exercise connected acquisition against the in-memory fetch above. A warm
    // development cache must never mask a corrupt or unavailable fixture.
    return spawnSync(executable, ["--import", preload, join(ROOT, HYDRATE), ...args], {
      cwd: root, stdio: "pipe", env: { ...process.env, CITYSCROLL_PIN_MODE: "live" },
    });
  };
}

for (const all of [false, true]) test(`warehouse cold ${all ? "all" : "due"} run prepares the spine and companion files before every consumer`, () => {
  withTempDirSync("warehouse-refresh", (root) => {
    const calls = [];
    const missing = [];
    const age = { generated_at: WAREHOUSE_RUN_AT };
    const hydrate = pinnedInputs(root, { "procurement-spine-sources": { [SPINE]: seed } });
    const required = new Map([
      [CHECKBOOK, [EXAMS_INPUT, AWARDS_INPUT, SPINE]],
      [REGISTERED, [EXAMS_INPUT, AWARDS_INPUT, SPINE]],
      [SHARED, [SPINE, AWARDS_INPUT, REGISTERED_INPUT, REGISTERED_SHARD, PAYMENTS_INPUT]],
      [HISTORY, [REGISTERED_INPUT, REGISTERED_SHARD]],
      [COMMITTEE, [PERSON_INPUT, MEMBERSHIPS_INPUT]],
      [REMOTE_MCP, [EXAMS_INPUT]],
    ]);
    const receipt = runRefreshCommands(canonical(), {
      root, now: WAREHOUSE_RUN_AT, all,
      spawn(executable, [file, ...args]) {
        const tool = file.slice(root.length + 1);
        calls.push([tool, ...args]);
        const absent = (required.get(tool) || []).filter((path) => !existsSync(join(root, path)));
        if (absent.length) {
          missing.push([tool, ...absent]);
          return { status: 1 };
        }
        if (tool === HYDRATE) return hydrate(executable, [file, ...args]);
        if (tool === AWARDS) fixtureJson(root, AWARDS_INPUT, { ...age, rows: [] });
        if (tool === PAYMENTS) fixtureJson(root, PAYMENTS_INPUT, { ...age, rows: [] });
        if (tool === CHECKBOOK) {
          assert.deepEqual(JSON.parse(readFileSync(join(root, SPINE))), seed);
          fixtureJson(root, SPINE, published);
        }
        if ([REGISTERED, SHARED].includes(tool)) assert.deepEqual(JSON.parse(readFileSync(join(root, SPINE))), published);
        if (tool === STAFFING && args.length === 0) fixtureJson(root, EXAMS_INPUT, age);
        if (tool === PERSON_HUB) fixtureJson(root, PERSON_INPUT, age);
        if (tool === REGISTERED) {
          fixtureJson(root, REGISTERED_INPUT, { ...age, shards: [{ path: "analytics_registered_contracts/shard-000.json" }] });
          fixtureJson(root, REGISTERED_SHARD, { rows: [] });
        }
        if (tool === MEMBERSHIPS_PIN) fixtureJson(args[args.indexOf("--source-dir") + 1], MEMBERSHIPS_INPUT, age);
        return { status: 0 };
      },
    });
    assert.deepEqual(missing, []);
    assert.equal(receipt.status, "succeeded");
    for (const tool of [HYDRATE, AWARDS, PAYMENTS, CHECKBOOK, REGISTERED, HISTORY, PERSON_HUB, COMMITTEE, REMOTE_MCP, MEMBERSHIPS_PIN]) {
      assert.equal(calls.filter(([file]) => file === tool).length, 1, tool);
    }
    const position = (tool, ...flags) => calls.findIndex((call) => JSON.stringify(call) === JSON.stringify([tool, ...flags]));
    assert.ok(position(STAFFING, "--refresh") < position(STAFFING));
    assert.ok(position(STAFFING) < position(CHECKBOOK, "--refresh", "--publish"));
    assert.ok(position(CHECKBOOK, "--refresh", "--publish") < position(REGISTERED));
    assert.deepEqual(calls.find(([tool]) => tool === HYDRATE).slice(1, 4), ["--disposable-tree", "--dataset", "procurement-spine-sources"]);
    assert.ok(position(AWARDS) < position(CHECKBOOK, "--refresh", "--publish"));
    assert.ok(position(REGISTERED) < position(HISTORY));
    assert.ok(position(SHARED) > position(REGISTERED) && position(SHARED) > position(PAYMENTS));
    assert.ok(position("tools/build_money_award_links.mjs") >= 0);
    assert.equal(calls.some(([tool]) => tool === "tools/hydrate_procurement_release.mjs"), false);
    assert.deepEqual(JSON.parse(readFileSync(join(root, SPINE))), published);
    assert.equal(warehouseRebuildBlockers(canonical(), receipt, REBUILD).size, 0);
    assert.ok(position(PERSON_HUB) < position(COMMITTEE));
    const membership = calls.findIndex(([tool]) => tool === MEMBERSHIPS_PIN);
    assert.deepEqual(calls[membership].slice(1, 4), ["--disposable-tree", "--dataset", "official-committee-memberships-lookup"]);
    assert.ok(membership < position(COMMITTEE));
    assert.equal(existsSync(join(root, MEMBERSHIPS_INPUT)), false);
    assert.ok(existsSync(join(root, REGISTERED_INPUT)));
    assert.ok(existsSync(join(root, REGISTERED_SHARD)));
  });
});

test("the warehouse DOS refresh prepares both retained inputs and the hosted rail skips acquisition", () => {
  withTempDirSync("warehouse-dos-refresh", (root) => {
    const registry = canonical();
    const datasets = {
      "analytics-registered-contracts": {
        [REGISTERED_INPUT]: { shards: [{ path: "analytics_registered_contracts/shard-000.json" }] },
        [REGISTERED_SHARD]: { rows: [] },
      },
      "analytics-payments": { [PAYMENTS_INPUT]: { rows: [] } },
    };
    const dos = "tools/build_dos_entities_vendor_lookup.mjs";
    const run = (rail, mode = "verified") => {
      const hydrate = pinnedInputs(root, datasets, mode);
      const calls = [];
      const receipt = runRefreshCommands(registry, {
        root, rail, now: WAREHOUSE_RUN_AT, artifactIds: ["dos-entities"], dependentMaterializers: false,
        spawn(executable, [file, ...args]) {
          const tool = file.slice(root.length + 1);
          calls.push(tool);
          if (tool === HYDRATE) return hydrate(executable, [file, ...args]);
          assert.equal(tool, dos);
          assert.deepEqual(args, ["--from-soda", "--exact-only"]);
          for (const path of [REGISTERED_INPUT, REGISTERED_SHARD, PAYMENTS_INPUT]) assert.ok(existsSync(join(root, path)));
          return { status: 0 };
        },
      });
      return { calls, receipt };
    };
    assert.deepEqual(run("hosted").calls, []);
    assert.deepEqual(run("all").calls, [HYDRATE, HYDRATE, dos]);
    for (const path of [REGISTERED_INPUT, REGISTERED_SHARD, PAYMENTS_INPUT]) assert.ok(!existsSync(join(root, path)));
    const failed = run("all", "unavailable");
    assert.deepEqual(failed.calls, [HYDRATE]);
    assert.ok(failed.receipt.commands.some((row) => row.command[1] === dos && row.blocked_by === "contracts-registered"));
  });
});

test("cold registered projection derives exact PINs without publishing a provisional Browse population", () => {
  withTempDirSync("cold-registered", (root) => {
    const index = "site/data/procurement_browse_rows.json";
    const shard = "site/data/procurement_browse_rows_population/shard-000.json";
    const contract = { contract_id: "CT1", prime_contract_id: "CT1", agency: "Department of Alpha", prime_vendor: "Example",
      registered: "2026-12-02", start: "2026-12-01" };
    fixtureJson(root, index, { shards: [{ path: shard.slice("site/data/".length) }] });
    fixtureJson(root, SPINE, { ...published, rows: { checkbook_contracts: [
      { ...contract, selection_bucket: "new_unique", pin: "10026P0001001" },
    ] } });
    fixtureJson(root, AWARDS_INPUT, { rows: [] });
    fixtureJson(root, "site/data/mta_procurement_sources.json", { annual_contracts: [], cd_awards: [] });
    fixtureJson(root, "warehouse/raw/checkbook-contracts/normalized.json", {
      schema: "cityscroll.checkbook_contracts.normalized.v1", generated_at: WAREHOUSE_RUN_AT, rows: [contract],
    });
    // Run the CLI against a disposable data tree. Resolve its code dependencies
    // from the checkout and the compiler's static exam import from a fixture.
    const script = join(root, REGISTERED);
    mkdirSync(dirname(script), { recursive: true });
    copyFileSync(join(ROOT, REGISTERED), script);
    const preload = join(root, "imports.mjs");
    writeFileSync(preload, `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        if (specifier.endsWith("/staffing_exams.json")) {
          return next(${JSON.stringify(new URL("./fixtures/exam-openness/staffing_exams.json", import.meta.url).href)}, context);
        }
        if (context.parentURL?.endsWith("/${REGISTERED}")) {
          return next(new URL(specifier, ${JSON.stringify(new URL("../" + REGISTERED, import.meta.url).href)}).href, context);
        }
        return next(specifier, context);
      } });
    `);
    const result = spawnSync(process.execPath, ["--import", preload, script], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(join(root, REGISTERED_INPUT)));
    assert.equal(manifest.generated_at, WAREHOUSE_RUN_AT);
    const projection = JSON.parse(readFileSync(join(root, "site/data", manifest.shards[0].path)));
    assert.equal(projection.rows[0].pin, "10026P0001001");
    assert.equal(existsSync(join(root, shard)), false);
    assert.equal(existsSync(join(root, "site/data/shared_procurement_read_model.json")), false);
  });
});

test("unavailable or invalid seeds and unsuccessful producers block the model and the later rebuild", () => {
  for (const mode of ["absent", "unavailable", "corrupt", "invalid", "unchanged", CHECKBOOK, AWARDS, PAYMENTS, REGISTERED]) {
    withTempDirSync("spine-failure", (root) => {
      const hydrate = pinnedInputs(root, mode === "absent" ? {} : {
        "procurement-spine-sources": { [SPINE]: mode === "invalid" ? { rows: {} } : seed },
      }, mode);
      const calls = [];
      const registry = canonical();
      const receipt = runRefreshCommands(registry, {
        root, now: WAREHOUSE_RUN_AT,
        spawn(executable, [file, ...args]) {
          const tool = file.slice(root.length + 1);
          calls.push(tool);
          if (tool === HYDRATE) return hydrate(executable, [file, ...args]);
          if (tool === AWARDS) fixtureJson(root, AWARDS_INPUT, { rows: [] });
          if (tool === CHECKBOOK && mode !== "unchanged") fixtureJson(root, SPINE, published);
          if (tool === PAYMENTS) fixtureJson(root, PAYMENTS_INPUT, { rows: [] });
          if (tool === REGISTERED) fixtureJson(root, REGISTERED_INPUT, { rows: [] });
          return { status: tool === mode ? 17 : 0 };
        },
      });
      assert.equal(receipt.status, "partial", mode);
      assert.equal(calls.includes(SHARED), false, mode);
      assert.ok(calls.includes("tools/build_rules_meetings_domain_observations.mjs"));
      const blockers = warehouseRebuildBlockers(registry, receipt, REBUILD);
      assert.ok(blockers.has("derived-json-build-boundary"), mode);
      const wroteSpine = [PAYMENTS, REGISTERED].includes(mode);
      assert.equal(existsSync(join(root, SPINE)), wroteSpine, mode);
      if (["absent", "unavailable", "corrupt", "invalid"].includes(mode)) {
        assert.equal(calls.includes(CHECKBOOK), false);
        assert.equal(receipt.commands.find((row) => row.input_id === "procurement-spine-sources").status, "failed");
      }
    });
  }
});

test("a reused warehouse treats an existing Checkbook spine as a seed", () => {
  for (const mode of ["fresh", "unchanged", "failed-payments"]) {
    withTempDirSync("warehouse-spine-seed", (root) => {
      const registry = canonical();
      for (const artifact of registry.first_class_artifacts) {
        fixtureJson(root, artifact.public_artifact_path, { generated_at: WAREHOUSE_RUN_AT });
      }
      fixtureJson(root, EXAMS_INPUT, {});
      // Even an already population-backed spine from an earlier run is only a seed.
      fixtureJson(root, SPINE, published);
      const calls = [];
      const receipt = runRefreshCommands(registry, {
        root, now: WAREHOUSE_RUN_AT, all: true,
        spawn(_executable, [file]) {
          const tool = file.slice(root.length + 1);
          calls.push(tool);
          if (tool === CHECKBOOK && mode !== "unchanged") {
            fixtureJson(root, SPINE, {
              ...published,
              rows: { checkbook_contracts: [{ prime_contract_id: "CT-2" }] },
            });
          }
          return { status: tool === PAYMENTS && mode === "failed-payments" ? 17 : 0 };
        },
      });
      assert.ok(calls.includes(CHECKBOOK), mode);
      assert.ok(calls.includes(PAYMENTS), mode);
      assert.equal(calls.includes(HYDRATE), false, mode);
      assert.equal(calls.includes(SHARED), mode === "fresh", mode);
      const failure = receipt.commands.find((row) => row.command[1] ===
        (mode === "failed-payments" ? PAYMENTS : CHECKBOOK));
      assert.equal(failure?.status, mode === "fresh" ? "succeeded" : "failed", mode);
      if (mode === "unchanged") {
        assert.match(failure.reason, /did not publish a population-backed procurement spine/);
      }
    });
  }
});

test("standalone rebuild stages only missing non-due companions and never substitutes for a selected producer", async () => {
  await withTempDir("spine-rebuild", async (root) => {
    fixtureJson(root, SPINE, published);
    fixtureJson(root, REGISTERED_INPUT, { rows: [] });
    const hydrate = pinnedInputs(root, {
      "procurement-spine-sources": { [SPINE]: seed },
      "analytics-payments": { [PAYMENTS_INPUT]: { rows: [] } },
      "ocp-awards-warehouse-lookup": { [AWARDS_INPUT]: { rows: [] } },
    });
    const registry = canonical();
    const receipt = { commands: [] };
    await withWarehouseRebuildInputs(root, registry, receipt, REBUILD, async (blockers) => {
      assert.equal(blockers.size, 0);
      assert.deepEqual(JSON.parse(readFileSync(join(root, SPINE))), published);
      for (const path of [AWARDS_INPUT, PAYMENTS_INPUT]) assert.ok(existsSync(join(root, path)));
    }, hydrate);
    for (const path of [AWARDS_INPUT, PAYMENTS_INPUT]) assert.equal(existsSync(join(root, path)), false);
    assert.deepEqual(JSON.parse(readFileSync(join(root, SPINE))), published);
    receipt.commands.push({ kind: "owning-builder", status: "succeeded", command: ["node", PAYMENTS] });
    await withWarehouseRebuildInputs(root, registry, receipt, REBUILD, async (blockers) => {
      assert.equal(blockers.get("derived-json-build-boundary"), "contracts-payments");
      assert.equal(existsSync(join(root, PAYMENTS_INPUT)), false);
    }, hydrate);
  });
});

test("a non-due registered manifest gets only verified pinned shards for its selected consumer", () => {
  for (const mode of ["verified", "unavailable", "corrupt", "different-local-manifest"]) {
    withTempDirSync("warehouse-pin", (root) => {
      const registry = canonical();
      registry.first_class_artifacts = registry.first_class_artifacts.filter(
        (row) => ["contracts-registered", "agency-procurement-history-by-agency"].includes(row.id),
      );
      const manifest = { generated_at: WAREHOUSE_RUN_AT, shards: [{ path: "analytics_registered_contracts/shard-000.json" }] };
      const localManifest = mode === "different-local-manifest" ? { ...manifest, fixture_variant: true } : manifest;
      fixtureJson(root, REGISTERED_INPUT, localManifest);
      const shard = { rows: [{ fixture: "registered contract" }] };
      const hydrate = pinnedInputs(root, {
        "unrelated-release": { "site/data/unrelated.json": manifest },
        "analytics-registered-contracts": { [REGISTERED_INPUT]: manifest, [REGISTERED_SHARD]: shard },
      }, mode);
      const commands = [];
      const receipt = runRefreshCommands(registry, {
        root, now: WAREHOUSE_RUN_AT, deliveryOwners: new Map(),
        spawn(executable, [file, ...args]) {
          const tool = file.slice(root.length + 1);
          commands.push(tool);
          if (tool === HYDRATE) return hydrate(executable, [file, ...args]);
          if (tool === HISTORY) {
            assert.deepEqual(JSON.parse(readFileSync(join(root, REGISTERED_SHARD), "utf8")), shard);
          } else {
            assert.equal(tool, "tools/build_source_health_observations.mjs");
          }
          return { status: 0 };
        },
      });
      const pin = receipt.commands.find((row) => row.kind === "pinned-input");
      assert.deepEqual(JSON.parse(readFileSync(join(root, REGISTERED_INPUT), "utf8")), localManifest);
      assert.equal(existsSync(join(root, REGISTERED_SHARD)), false, "pin bytes must not reach publication");
      assert.equal(existsSync(join(root, "site/data/unrelated.json")), false);
      assert.equal(commands.includes(CHECKBOOK), false, "a non-due source must not be acquired");
      if (mode === "verified") {
        assert.equal(receipt.status, "succeeded");
        assert.equal(pin.status, "succeeded");
        assert.deepEqual(pin.input_releases, [{ dataset_id: "analytics-registered-contracts", release_id: "fixture-release", file_count: 2 }]);
        assert.equal(commands.filter((tool) => tool === HISTORY).length, 1);
      } else {
        assert.equal(receipt.status, "partial", mode);
        assert.equal(pin.status, "failed");
        assert.equal(commands.includes(HISTORY), false);
        assert.equal(receipt.commands.find((row) => row.command[1] === HISTORY).blocked_by, "contracts-registered");
      }
    });
  }
});

test("selected producer failures block their dependents without falling back to retained files", () => {
  for (const failedCommand of [STAFFING, CHECKBOOK, REGISTERED]) {
    withTempDirSync("warehouse-refresh-failure", (root) => {
      const registry = canonical();
      registry.first_class_artifacts = registry.first_class_artifacts.filter(
        (row) => ["contracts-registered", "ocp-awards", "agency-procurement-history-by-agency", "staffing-exams", "rules-domain"].includes(row.id),
      );
      fixtureJson(root, SPINE, seed);
      fixtureJson(root, AWARDS_INPUT, { rows: [] });
      fixtureJson(root, REGISTERED_INPUT, { fixture: "previous generation" });
      fixtureJson(root, EXAMS_INPUT, { fixture: "previous generation" });
      const calls = [];
      const receipt = runRefreshCommands(registry, {
        root, now: WAREHOUSE_RUN_AT, all: true, deliveryOwners: new Map(),
        spawn(_executable, [file, ...flags]) {
          const tool = file.slice(root.length + 1);
          calls.push(tool);
          if (tool === CHECKBOOK && failedCommand !== CHECKBOOK) fixtureJson(root, SPINE, published);
          // The exams acquisition succeeds here and its distinct owning builder fails.
          return { status: tool === failedCommand && !(tool === STAFFING && flags.includes("--refresh")) ? 17 : 0 };
        },
      });
      assert.equal(receipt.status, "partial");
      const failure = receipt.commands.find((row) => row.status === "failed");
      assert.equal(failure.command[1], failedCommand);
      assert.equal(failure.exit_code, 17);
      assert.equal(receipt.commands.some((row) => row.kind === "pinned-input"), false);
      assert.equal(receipt.commands.find((row) => row.command[1] === HISTORY).blocked_by, "contracts-registered");
      assert.equal(calls.includes(HISTORY), false);
      assert.equal(calls.includes(CHECKBOOK), failedCommand !== STAFFING);
      assert.ok(calls.includes("tools/build_rules_meetings_domain_observations.mjs"));
    });
  }
});

test("the hosted run does not prepare warehouse pinned inputs or execute a release-owned producer", () => {
  const registry = canonical();
  registry.first_class_artifacts = registry.first_class_artifacts.filter(
    (row) => ["committee-graph", "person-hub", "rules-domain", "contracts-registered", "contracts-procurement-rows"].includes(row.id),
  );
  const calls = [];
  const receipt = runRefreshCommands(registry, {
    root: "/fixture", now: WAREHOUSE_RUN_AT, all: true, rail: "hosted",
    deliveryOwners: new Map([["person-hub", "r2-release-group:fixture"], ["contracts-procurement-rows", "r2-release-group:procurement"]]),
    spawn(_executable, [file]) { calls.push(file); return { status: 0 }; },
  });
  assert.equal(receipt.status, "succeeded");
  assert.equal(calls.includes(`/fixture/${COMMITTEE}`), false);
  assert.equal(calls.includes(`/fixture/${HYDRATE}`), false);
  assert.equal(calls.includes(`/fixture/${SHARED}`), false);
  assert.equal(calls.includes(`/fixture/${PERSON_HUB}`), false);
  assert.equal(receipt.commands.some((row) => row.kind === "pinned-input"), false);
  assert.equal(receipt.commands.find((row) => row.command[1] === PERSON_HUB).delivery_owner, "r2-release-group:fixture");
});

test("hosted refresh reads published awards and Council inputs while running the independent materializers", () => {
  const registry = canonical();
  const ids = ["committee-graph", "upcoming-council-meetings", "meeting-notices", "shared-meetings",
    "ocp-awards", "contracts-open", "contracts-resident-snapshot"];
  registry.first_class_artifacts = registry.first_class_artifacts.filter(({ id }) => ids.includes(id));
  const warehouseOnly = [
    COMMITTEE, "tools/acquire_upcoming_council_meetings.mjs", "tools/build_ocp_warehouse_lookup.mjs",
  ];
  const calls = [];
  const receipt = runRefreshCommands(registry, {
    root: "/fixture", now: WAREHOUSE_RUN_AT, all: true, rail: "hosted",
    spawn(_executable, [file]) {
      const command = file.slice("/fixture/".length);
      calls.push(command);
      return { status: warehouseOnly.includes(command) ? 1 : 0 };
    },
  });
  for (const command of warehouseOnly) {
    assert.ok(!calls.includes(command), command);
    const skipped = receipt.commands.find((row) => row.command[1] === command);
    assert.equal(skipped.status, "skipped", command);
    assert.match(skipped.reason, /warehouse-backed refresh rail/, command);
  }
  for (const command of [
    "tools/build_meeting_notice_materialization.mjs", "tools/build_primary_documents.mjs",
    "tools/build_money_resident_snapshot.mjs", "tools/build_notice_context_lookup.mjs",
  ]) assert.ok(calls.includes(command), command);
  assert.equal(receipt.status, "succeeded");
});

test("warehouse refresh still attempts awards and blocks resident contract derivation on a failed producer", () => {
  const registry = canonical();
  const ids = ["ocp-awards", "contracts-open", "contracts-resident-snapshot"];
  registry.first_class_artifacts = registry.first_class_artifacts.filter(({ id }) => ids.includes(id));
  const calls = [];
  const receipt = runRefreshCommands(registry, {
    root: "/fixture", now: WAREHOUSE_RUN_AT, all: true,
    spawn(_executable, [file]) {
      const command = file.slice("/fixture/".length);
      calls.push(command);
      return { status: command === "tools/build_ocp_warehouse_lookup.mjs" ? 1 : 0 };
    },
  });
  assert.equal(calls.filter((command) => command === "tools/build_ocp_warehouse_lookup.mjs").length, 1);
  assert.ok(!calls.includes("tools/build_money_resident_snapshot.mjs"));
  assert.ok(!calls.includes("tools/build_notice_context_lookup.mjs"));
  const blocked = receipt.commands.find((row) => row.command[1] === "tools/build_money_resident_snapshot.mjs");
  assert.equal(blocked.blocked_by, "ocp-awards");
  assert.equal(receipt.status, "partial");
});

test("hosted resident contract builder consumes a verified awards pin in a cold checkout", () => {
  withTempDirSync("hosted-contract-snapshot", (root) => {
    const registry = canonical();
    registry.first_class_artifacts = registry.first_class_artifacts.filter(
      ({ id }) => ["ocp-awards", "contracts-resident-snapshot"].includes(id),
    );
    const snapshot = registry.first_class_artifacts.find(({ id }) => id === "contracts-resident-snapshot");
    const publishedAt = "2026-12-10T22:24:26.058Z";
    fixtureJson(root, "site/data/money_default_open.json", { generated_at: WAREHOUSE_RUN_AT, notices: [] });
    fixtureJson(root, "site/data/money_domain_observations.json", { rows: [{ request_id: "fixture-award" }] });
    const hydrate = pinnedInputs(root, {
      "ocp-awards-warehouse-lookup": {
        [AWARDS_INPUT]: { materialized_at: publishedAt, rows: [{ request_id: "fixture-award", vendor: "Fixture vendor" }] },
      },
    });
    assert.ok(!existsSync(join(root, AWARDS_INPUT)));
    assert.equal(hydrate(process.execPath, [
      join(root, HYDRATE), "--source-dir", root, "--disposable-tree", "--dataset", "ocp-awards-warehouse-lookup",
    ]).status, 0);
    const builder = join(root, snapshot.builder_command[1]);
    mkdirSync(dirname(builder), { recursive: true });
    copyFileSync(join(ROOT, snapshot.builder_command[1]), builder);
    const result = runRefreshCommands(registry, {
      root, now: WAREHOUSE_RUN_AT, all: true, rail: "hosted", dependentMaterializers: false,
      spawn(executable, [file, ...args]) {
        assert.equal(file, builder);
        return spawnSync(executable, [realpathSync(file), ...args], { cwd: root, stdio: "pipe" });
      },
    });
    assert.equal(result.status, "succeeded");
    const output = JSON.parse(readFileSync(join(root, snapshot.public_artifact_path)));
    assert.equal(output.rows[0].vendor, "Fixture vendor");
    assert.equal(output.source_vintages.award_warehouse, publishedAt);
  });
});

test("scheduled payment materialization invokes the analytical payments builder", () => {
  const payment = canonical().first_class_artifacts.find((row) => row.id === "contracts-payments");
  const calls = [];
  withTempDirSync("payment-refresh", (root) => {
    const receipt = runRefreshCommands({ first_class_artifacts: [{ ...payment, dependent_materializers: [] }] }, {
      root, now: "2026-10-10T12:00:00.000Z", all: true,
      spawn(command, args) {
        calls.push([command, ...args]);
        if (args[0] === join(root, PAYMENTS)) fixtureJson(root, PAYMENTS_INPUT, { rows: [] });
        return { status: 0 };
      },
    });
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(calls[0], [process.execPath, join(root, "tools/build_analytical_payments.mjs")]);
  });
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
  assert.deepEqual(receipt.required_failure_paths, ["site/data/required.json"]);
  assert.throws(() => assertFirstClassRefreshSucceeded(receipt), /required hosted first-class refresh failed[\s\S]*Blocked downstream/);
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

test("staffing-exams freshness is measured from the served release, not the eligible-list establishment date", async () => {
  const registry = canonical();
  const staffingExams = registry.first_class_artifacts.find((row) => row.id === "staffing-exams");
  assert.equal(staffingExams.freshness_source, "served_release");
  assert.deepEqual(staffingExams.vintage_fields, ["sources_retrieved_as_of"]);

  await withTempDir("staffing-exams", async (root) => {
    const write = (value) => {
      const target = join(root, staffingExams.public_artifact_path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    const now = "2026-09-05T12:00:00.000Z";
    const definitions = [staffingExams];
    // DCAS last established an eligible list on 2026-08-26. A checkout copy can
    // carry a fresh retrieval stamp and still must not count: the served release
    // is the only freshness source.
    const upstream = {
      data_current_as_of: "2026-08-26",
      list_current_as_of: "2026-08-26",
      open_window_as_of: "2026-09-05",
      exams: [{}, {}],
    };

    write({ ...upstream, sources_retrieved_as_of: "2026-09-05" });
    const checkoutOnly = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(checkoutOnly.surfaces[0].freshness_state, "unavailable");
    assert.equal(checkoutOnly.surfaces[0].source_vintage, null);

    const fresh = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, {
      root,
      now,
      servedVintages: { "staffing-exams": { vintage: "2026-09-05T00:00:00.000Z", population: 2 } },
    });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");
    assert.equal(fresh.surfaces[0].source_vintage, "2026-09-05T00:00:00.000Z");

    const stale = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, {
      root,
      now,
      servedVintages: { "staffing-exams": { vintage: "2026-07-20T00:00:00.000Z", population: 2 } },
    });
    assert.equal(stale.surfaces[0].freshness_state, "stale");
  });
});

test("official-cfb-influence freshness is measured from the served release, not the publisher's own filing clock", async () => {
  const registry = canonical();
  const cfb = registry.first_class_artifacts.find((row) => row.id === "official-cfb-influence");
  assert.equal(cfb.freshness_source, "served_release");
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
    // The Campaign Finance Board has filed nothing since 2025-12-19. A quiet
    // publisher clock on a checkout copy must not read as a current check.
    const upstream = {
      publisher_updated_at: "2025-12-19T15:24:13.000Z",
      retrieved_at: "2026-09-01T00:00:00.000Z",
      edge_count: 1398,
    };

    write({ ...upstream, checked_at: "2026-09-07T06:00:00.000Z" });
    const checkoutOnly = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, { root, now });
    assert.equal(checkoutOnly.surfaces[0].freshness_state, "unavailable");

    const fresh = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, {
      root,
      now,
      servedVintages: { "official-cfb-influence": { vintage: "2026-09-07T06:00:00.000Z", population: 1398 } },
    });
    assert.equal(fresh.surfaces[0].freshness_state, "fresh");
    assert.equal(fresh.surfaces[0].source_vintage, "2026-09-07T06:00:00.000Z");

    const unchecked = buildFirstClassFreshnessReport({ first_class_artifacts: definitions }, {
      root,
      now,
      servedVintages: { "official-cfb-influence": { vintage: "2026-07-01T06:00:00.000Z", population: 1398 } },
    });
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

  // Every hosted acquisition surface passes the hosted rail.
  const workflow = readFileSync(new URL("../.github/workflows/first-class-refresh.yml", import.meta.url), "utf8");
  assert.match(workflow, /first_class_refresh\.mjs "\$mode" --rail hosted/);
  const build = readFileSync(new URL("../tools/build_cloudflare_pages.mjs", import.meta.url), "utf8");
  assert.match(build, /"--run-due",\s*\n\s*"--rail", "hosted",/);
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
  const [workflow] = parseWorkflowText(readFileSync(new URL("../.github/workflows/deploy-cloudflare-pages.yml", import.meta.url), "utf8"));
  const [monitor] = parseWorkflowText(readFileSync(new URL("../.github/workflows/tier2-civic-monitor.yml", import.meta.url), "utf8"));
  const retainedPaths = workflowSteps(workflow)
    .filter((step) => step.uses === "actions/upload-artifact@v4")
    .flatMap((step) => String(step.with?.path || "").split("\n"));
  for (const artifact of [
    ".artifacts/first-class-refresh-plan.json",
    ".artifacts/first-class-refresh-receipt.json",
    "_site/data/first_class_freshness_report.json",
  ]) assert.ok(retainedPaths.includes(artifact), artifact);
  assert.equal(stepsInvoking(workflow, "tools/first_class_live_smoke.mjs").length, 0);
  const liveFreshness = stepsInvoking(monitor, "tools/first_class_live_smoke.mjs");
  assert.equal(liveFreshness.length, 1);
  assert.equal(liveFreshness[0]["continue-on-error"], true);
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
    artifact: "site/data/entity_intelligence_lookup.json (project_agency_vendor bundle) and site/data/property_domain_observations.json (entity_refs_all)",
    generator: "tools/build_project_agency_vendor_evidence.mjs",
  },
  {
    artifact: "site/data/person_votes_lookup.json",
    generator: "tools/build_person_votes_lookup.mjs",
  },
];

test("the declared materializer graph regenerates every committed derived artifact with a freshness assertion", () => {
  const registry = canonical();
  const rebuildRegistry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8"));
  const rebuiltBuilders = new Set(rebuildRegistry.rebuild_sequence.flatMap((step) => step.covers ?? []));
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
    assert.ok(
      rebuiltBuilders.has(generator),
      `${derivedArtifact} has a freshness assertion but ${generator} is not in the committed read-model rebuild set`,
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

test("the awards lookup freshness reads the served release and fails closed without it", () => {
  // The lookup left Git. A checkout copy, even a fresh one, is not the
  // freshness source. The Pages build passes the served release's vintage and
  // population; a missing override stays unavailable instead of trusting the
  // file that used to be committed.
  const registry = canonical();
  const definition = registry.first_class_artifacts.find((row) => row.id === "ocp-awards");
  assert.ok(definition, "ocp-awards must remain declared in the first-class registry");
  assert.equal(definition.freshness_source, "served_release");
  assert.equal(definition.hard_maximum_age_hours, 720, "ocp-awards hard maximum must stay 720h");
  const now = "2026-12-12T12:00:00.000Z";
  const missing = buildFirstClassFreshnessReport(registry, { root: ROOT, now });
  const missingSurface = missing.surfaces.find((row) => row.id === "ocp-awards");
  assert.equal(missingSurface.freshness_state, "unavailable");
  assert.equal(missingSurface.source_vintage, null);
  const fresh = buildFirstClassFreshnessReport(registry, {
    root: ROOT,
    now,
    servedVintages: {
      "ocp-awards": { vintage: "2026-12-11T12:00:00.000Z", population: 54187 },
    },
  });
  const freshSurface = fresh.surfaces.find((row) => row.id === "ocp-awards");
  assert.equal(freshSurface.freshness_state, "fresh");
  assert.equal(freshSurface.population_count, 54187);
  const stale = buildFirstClassFreshnessReport(registry, {
    root: ROOT,
    now,
    servedVintages: {
      "ocp-awards": { vintage: "2026-10-01T00:00:00.000Z", population: 54187 },
    },
  });
  assert.equal(stale.surfaces.find((row) => row.id === "ocp-awards").freshness_state, "stale");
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

test("every refresh step runs under a deadline with a hard kill", () => {
  const seen = [];
  runRefreshCommands({ first_class_artifacts: [artifact("one", "site/data/one.json")] }, {
    root: "/fixture",
    now: "2026-09-04T12:00:00.000Z",
    all: true,
    stdio: "pipe",
    spawn(_command, _args, spawnOptions) { seen.push(spawnOptions); return { status: 0 }; },
  });
  assert.equal(seen.length, 3);
  for (const spawnOptions of seen) {
    assert.equal(spawnOptions.timeout, 90 * 60 * 1000);
    assert.equal(spawnOptions.killSignal, "SIGKILL");
    assert.equal(spawnOptions.maxBuffer, 1024 * 1024);
  }
  assert.equal(resolveStepTimeoutMs({}, {}), 90 * 60 * 1000);
  assert.equal(resolveStepTimeoutMs({}, { FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS: "1500" }), 1500);
  assert.equal(resolveStepTimeoutMs({ stepTimeoutMs: 250 }, { FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS: "1500" }), 250);
  for (const value of ["0", "-1", "0.5", "later", "Infinity", "4294967296"]) {
    assert.throws(
      () => resolveStepTimeoutMs({}, { FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS: value }),
      /must be an integer in milliseconds/,
    );
  }
});

test("a refresh step that never exits is killed at the step deadline and recorded as failed", { timeout: 20000 }, () => {
  withTempDirSync("first-class-step-deadline", (root) => {
    mkdirSync(join(root, "tools"), { recursive: true });
    // Holds the event loop open far past the deadline, like a stalled child.
    writeFileSync(join(root, "tools/acquire.mjs"), "setTimeout(() => {}, 60_000);\n");
    const started = performance.now();
    const receipt = runRefreshCommands({ first_class_artifacts: [artifact("one", "site/data/one.json")] }, {
      root,
      now: "2026-09-04T12:00:00.000Z",
      all: true,
      stdio: "pipe",
      stepTimeoutMs: 400,
    });
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 10000, `a stalled step must be bounded, took ${elapsedMs.toFixed(1)} ms`);
    const acquisition = receipt.commands.find((row) => row.kind === "acquisition");
    assert.equal(acquisition.status, "failed");
    assert.equal(acquisition.exit_code, null);
    assert.equal(acquisition.reason, "step exceeded the 400 ms deadline and was stopped");
    // The dependent builder is skipped, exactly as for any failed acquisition.
    assert.equal(receipt.commands.find((row) => row.kind === "owning-builder").status, "skipped");
  });
});

test("a verified geography hold skips only its own work and a real failure stays red", () => {
  const registry = canonical();
  const run = (code) => runRefreshCommands(registry, {
    artifactIds: ["community-board-geography"], rail: "hosted", deliveryOwners: new Map(),
    spawn: (_, args) => {
      assert.ok(args[0].endsWith("/build_district_boundaries.mjs"));
      assert.ok(args.includes("--retain-unreviewed-generation"));
      return {status: code};
    },
  });
  const retained = run(3);
  assert.equal(retained.status, "partial");
  assert.doesNotThrow(() => assertFirstClassRefreshSucceeded(retained));
  const geo = registry.first_class_artifacts.find((item) => item.id === "community-board-geography");
  const state = (refreshReceipt) => buildFirstClassFreshnessReport({first_class_artifacts: [geo]}, {
    now: "2026-12-15T12:00:00Z", servedVintages: {[geo.id]: {vintage: "2026-11-01T00:00:00Z", population: 59}},
    refreshReceipt,
  }).surfaces[0].freshness_state;
  assert.equal(state(null), "fresh");
  assert.equal(state(retained), "degraded");
  assert.equal(retained.commands.length, 4);
  for (const row of retained.commands) {
    assert.equal(row.status, "skipped");
    assert.match(row.reason, /geography/);
    assert.equal(row.blocked_by, undefined);
  }
  const broken = run(1);
  assert.equal(broken.commands[0].status, "failed");
  assert.equal(broken.commands[1].blocked_by, "acquisition");
  assert.notEqual(broken.status, "succeeded");
});

test("rejecting thin meeting notices at acquisition isolates the failure from required calendars", () => {
  const registry = canonical();
  const ids = ["meeting-notices", "shared-meetings", "people-organizations", "pdc-calendar", "oath-trial-calendar"];
  registry.first_class_artifacts = registry.first_class_artifacts.filter(({ id }) => ids.includes(id));
  const run = failedTool => runRefreshCommands(registry, {
    root: "/fixture", now: WAREHOUSE_RUN_AT, all: true, rail: "hosted",
    spawn(_executable, [file]) {
      return { status: file === "/fixture/tools/" + failedTool ? 1 : 0 };
    },
  });
  const retained = run("build_meeting_notice_materialization.mjs");
  assert.equal(retained.status, "partial");
  assert.deepEqual(retained.required_failure_paths, []);
  assert.deepEqual(retained.commands.filter(row => row.status === "failed").map(row => row.source_contract_ids), [["city-record"]]);
  const calendars = ["site/data/oath_trial_calendar.json", "site/data/pdc_calendar.json"];
  for (const path of calendars) {
    assert.ok(retained.commands.some(row => row.kind === "dependent-materializer"
      && row.command[1] === "tools/build_primary_documents.mjs" && row.artifact_paths.includes(path) && row.status === "succeeded"));
  }
  const corrupt = run("build_primary_documents.mjs");
  assert.equal(corrupt.status, "failed");
  assert.deepEqual(corrupt.required_failure_paths, calendars);
});

test("a required producer that writes before failing cannot contaminate its successful sibling", () => {
  withTempDirSync("hosted-publication", (root) => {
    const bad = { ...artifact("bad", "site/bad.json"), hosted_refresh_required: true };
    const good = { ...artifact("good", "site/good.json", "source-b"),
      acquisition_command: ["node", "tools/good.mjs"], builder_command: ["node", "tools/build-good.mjs"] };
    const read = name => readFileSync(join(root, "site", name), "utf8");
    const write = (name, text) => writeFileSync(join(root, "site", name), text);
    mkdirSync(join(root, "site"));
    write("bad.json", "verified");
    const receipt = runRefreshCommands({ first_class_artifacts: [good, bad] }, {
      root, now: WAREHOUSE_RUN_AT, all: true, rail: "hosted", isolatePaths: ["site"],
      spawn(_exe, [tool]) {
        if (tool.endsWith("/good.mjs")) write("good.json", "new");
        if (tool.endsWith("/acquire.mjs")) {
          write("bad.json", "poisoned");
          write("good.json", "bad");
          write("abandoned.json", "partial");
          return { status: 1 };
        }
        if (tool.endsWith("/materialize.mjs")) write("joined", read("bad.json") + "/" + read("good.json"));
        return { status: 0 };
      },
    });
    assert.equal(read("joined"), "verified/new");
    assert.equal(existsSync(join(root, "site/abandoned.json")), false);
    assert.deepEqual(receipt.required_failure_paths, ["site/bad.json"]);
    assert.equal(receipt.status, "failed");
    assert.throws(() => assertFirstClassRefreshSucceeded(receipt), /required hosted/);
  });
});

test("hosted Git refresh keeps release inputs immutable across successful writers and shared producers", () => {
  withTempDirSync("hosted-pin", (root) => {
    const rel = "site/data/input.json";
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "pinned");
    const pinned = artifact("input", rel);
    const sibling = artifact("sibling", "site/sibling.json");
    const reader = { ...artifact("reader", "site/reader.json"),
      acquisition_command: ["node", "tools/other.mjs"], builder_command: ["node", "tools/read.mjs"] };
    const registry = { first_class_artifacts: [sibling, reader, pinned] };
    const ran = [];
    const receipt = runRefreshCommands(registry, {
      root, now: WAREHOUSE_RUN_AT, all: true, rail: "hosted", isolatePaths: ["site"],
      releasePins: new Map([[rel, createHash("sha256").update("pinned").digest("hex")]]),
      spawn(_exe, [tool]) {
        ran.push(tool);
        if (tool.endsWith("/other.mjs")) {
          writeFileSync(file, "producer-only");
          writeFileSync(join(root, "site/keep"), "current");
        }
        if (tool.endsWith("/read.mjs")) writeFileSync(join(root, "site/result"), readFileSync(file));
        return { status: 0 };
      },
    });
    assert.equal(readFileSync(join(root, "site/result"), "utf8"), "pinned");
    assert.equal(readFileSync(join(root, "site/keep"), "utf8"), "current");
    assert.ok(!ran.some(tool => tool.endsWith("/acquire.mjs")));
    assert.deepEqual(receipt.commands.find(row => row.delivery_owner === "r2-release-pin")?.artifact_paths,
      [rel, "site/sibling.json"]);
    assert.equal(receipt.status, "partial");
    const warehouse = runRefreshCommands(registry, { root, now: WAREHOUSE_RUN_AT, all: true,
      spawn() { return { status: 0 }; } });
    assert.ok(warehouse.commands.some(row => row.command[1] === "tools/acquire.mjs" && row.status === "succeeded"));
  });
});

test("the hosted publication boundary covers every hydrated cohort and rejects drift", () => {
  withHostedReleaseFixture(({ root, expected, catalogPath, catalogBody, defaultsPath, defaultsDigest }) => {
    const pins = hostedReleasePins(root);
    const direct = new Map(pins);
    direct.delete(defaultsPath);
    assert.deepEqual(direct, expected);

    writeFileSync(join(root, catalogPath), "mutated by verification");
    assert.throws(() => hostedReleasePins(root), /missing or mismatched/);
    unlinkSync(join(root, catalogPath));
    assert.throws(() => hostedReleasePins(root), /missing or mismatched/);
    writeFileSync(join(root, catalogPath), catalogBody);

    unlinkSync(join(root, defaultsPath));
    assert.throws(() => verifyReleasePins(root, new Map([[defaultsPath, defaultsDigest]])), /missing or mismatched/);
    writeFileSync(join(root, defaultsPath), "mutated by verification");
    assert.throws(() => verifyReleasePins(root, new Map([[defaultsPath, defaultsDigest]])), /missing or mismatched/);
  });
});

test("a pinned Land catalog binds the tracked defaults CI uses to reproduce it", () => {
  withHostedReleaseFixture(({ root, catalogPath, defaultsPath, defaultsDigest }) => {
    const source = JSON.parse(readFileSync(join(root, catalogPath), "utf8")).sources.defaults;
    const item = canonical().first_class_artifacts.find(a => a.id === "land-default");
    assert.equal(source.path, item.public_artifact_path);
    const pins = hostedReleasePins(root);
    assert.equal(pins.get(defaultsPath), defaultsDigest);
    verifyReleasePins(root, new Map([[defaultsPath, defaultsDigest]]));
    const receipt = runRefreshCommands({ first_class_artifacts: [item] }, {
      root, now: WAREHOUSE_RUN_AT, all: true, rail: "hosted", isolatePaths: ["site"],
      releasePins: new Map([[defaultsPath, defaultsDigest]]),
      spawn() { throw new Error("defaults cannot advance independently of the catalog"); },
    });
    assert.equal(receipt.commands[0].retained_generation, true);
    assert.equal(receipt.status, "partial");
  });
});

test("payment evidence served from the Checkbook release group is judged by its served vintage", async () => {
  const registry = canonical();
  const payments = registry.first_class_artifacts.find((row) => row.id === "contracts-payments");
  assert.equal(payments.public_artifact_path, "site/data/analytics_payments.json");
  assert.equal(payments.freshness_source, "served_release");
  const r2Registry = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url), "utf8"));

  const body = JSON.stringify({
    schema: "cityscroll.analytics_payments.v1",
    snapshot_date: "2026-12-18T12:28:26.491Z",
    generated_at: "2026-12-18T12:28:26.491Z",
    rows: [{}, {}, {}],
  });
  const digest = createHash("sha256").update(body).digest("hex");
  const served = (headers) => async () => new Response(body, { headers: { etag: `"${digest}"`, ...headers } });
  // Headers as the Worker sends them for a member of a promoted release group.
  const groupHeaders = {
    "x-cityscroll-data-plane": "r2-group-head",
    "x-cityscroll-data-release": "contracts-payments@20261218T122826Z-4d9b11eda50e",
    "x-cityscroll-group-generation": "9",
    "x-cityscroll-group-epoch": "13",
  };
  const now = "2026-12-18T16:33:44.000Z";
  const judge = async (fetchImpl) => {
    const { overrides } = await collectServedVintages({ r2Registry, sourceContracts: registry, fetchImpl });
    const report = buildFirstClassFreshnessReport({ first_class_artifacts: [payments] }, {
      root: "/nonexistent-checkout", now, servedVintages: overrides,
    });
    return { overrides, surface: report.surfaces[0], report };
  };

  const grouped = await judge(served(groupHeaders));
  assert.equal(grouped.overrides["contracts-payments"]?.vintage, "2026-12-18T12:28:26.491Z");
  assert.equal(grouped.overrides["contracts-payments"]?.population, 3);
  assert.equal(grouped.surface.source_vintage, "2026-12-18T12:28:26.491Z");
  assert.equal(grouped.surface.freshness_state, "fresh");
  assert.deepEqual(productionFreshnessFindings(grouped.report), []);

  // The gate stays closed for anything that is not the group's own member.
  for (const headers of [
    { ...groupHeaders, "x-cityscroll-data-release": "contracts-awards@20261218T122826Z-4d9b11eda50e" },
    { ...groupHeaders, "x-cityscroll-data-plane": "pages" },
    { ...groupHeaders, "x-cityscroll-data-plane": "r2-group-head", "x-cityscroll-data-release": "" },
  ]) {
    const refused = await judge(served(headers));
    assert.equal(refused.overrides["contracts-payments"], undefined);
    assert.equal(refused.surface.freshness_state, "unavailable");
    assert.match(productionFreshnessFindings(refused.report)[0], /unavailable first-class artifact/);
  }
  const tampered = await judge(async () => new Response(body, { headers: { ...groupHeaders, etag: `"${"0".repeat(64)}"` } }));
  assert.equal(tampered.overrides["contracts-payments"], undefined);
});

test("a catalog dataset that still commits to Git is judged by the copy production serves", async () => {
  // No catalog dataset commits to Git today. The bid documents did for three days,
  // so their contract stands in for one that does.
  const registry = canonical();
  const { freshness_source: _served, ...documents } = registry.first_class_artifacts
    .find((row) => row.id === "open-procurement-documents");
  const r2Registry = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url), "utf8"));
  const contract = { ...r2Registry.datasets.find((row) => row.dataset_id === documents.id), git_commit: true };
  assert.ok(contract.paths.includes(documents.public_artifact_path));

  await withTempDir("committed-served-vintage", async (root) => {
    // The checkout copy is twelve days old; the served release was built last night.
    const tracked = { generated_at: "2026-12-10T23:15:44.000Z", shards: [{}, {}] };
    mkdirSync(join(root, dirname(documents.public_artifact_path)), { recursive: true });
    writeFileSync(join(root, documents.public_artifact_path), JSON.stringify(tracked));
    const body = JSON.stringify({ generated_at: "2026-12-22T11:40:00.000Z", shards: [{}, {}, {}] });
    const digest = createHash("sha256").update(body).digest("hex");
    const now = "2026-12-22T23:50:00.000Z";
    const judge = async (fetchImpl) => {
      const requested = [];
      const { overrides } = await collectServedVintages({
        r2Registry: { datasets: [contract] },
        sourceContracts: { first_class_artifacts: [documents] },
        fetchImpl: async (url, init) => { requested.push(String(url)); return fetchImpl(url, init); },
      });
      const report = buildFirstClassFreshnessReport({ first_class_artifacts: [documents] }, {
        root, now, servedVintages: overrides,
      });
      return { requested, surface: report.surfaces[0] };
    };
    const served = (headers) => async () => new Response(body, { headers: {
      etag: `"${digest}"`,
      "x-cityscroll-data-plane": "r2",
      "x-cityscroll-data-release": `${documents.id}@20261222T114000Z-0123456789ab`,
      ...headers,
    } });

    const live = await judge(served({}));
    assert.deepEqual(live.requested, ["https://api.cityscroll.org/data/procurement_documents.json"]);
    assert.equal(live.surface.source_vintage, "2026-12-22T11:40:00.000Z");
    assert.equal(live.surface.freshness_state, "fresh");
    // The count still comes from the checkout the build publishes pages from.
    assert.equal(live.surface.population_count, 2);

    // Anything that is not this dataset's verified release leaves the checkout copy's vintage.
    for (const refused of [
      served({ "x-cityscroll-data-plane": "pages" }),
      served({ "x-cityscroll-data-release": "another-dataset@20261222T114000Z-0123456789ab" }),
      served({ etag: `"${"0".repeat(64)}"` }),
      async () => new Response("missing", { status: 404 }),
      async () => { throw new Error("unreachable"); },
    ]) {
      const kept = await judge(refused);
      assert.equal(kept.surface.source_vintage, tracked.generated_at);
      assert.equal(kept.surface.freshness_state, "stale");
    }
  });
});

test("agency M/WBE shares follow one successful registered-contract build without another pull", () => {
  const share = "tools/build_agency_mwbe_contract_share.mjs";
  for (const fail of [false, true]) {
    withTempDirSync("share-refresh", (root) => {
      fixtureJson(root, SPINE, seed);
      fixtureJson(root, AWARDS_INPUT, { rows: [] });
      fixtureJson(root, EXAMS_INPUT, {});
      const calls = [];
      const receipt = runRefreshCommands(canonical(), {
        artifactIds: ["agency-mwbe-contract-share", "contracts-registered"],
        root, now: WAREHOUSE_RUN_AT, deliveryOwners: new Map(), dependentMaterializers: false,
        spawn(_executable, [file]) {
          const tool = file.slice(root.length + 1);
          calls.push(tool);
          if (tool === CHECKBOOK) fixtureJson(root, SPINE, published);
          if (tool === REGISTERED && !fail) fixtureJson(root, REGISTERED_INPUT, { rows: [] });
          return { status: fail && tool === REGISTERED ? 1 : 0 };
        },
      });
      assert.deepEqual(calls, fail ? [CHECKBOOK, REGISTERED] : [CHECKBOOK, REGISTERED, share]);
      if (fail) assert.equal(receipt.commands.find(row => row.command[1] === share).blocked_by, "contracts-registered");
    });
  }
});

test("bsa-calendar skips hosted refresh without a document reader and is delivered by the warehouse data PR", () => {
  const registry = canonical();
  const bsa = registry.first_class_artifacts.find((row) => row.id === "bsa-calendar");
  assert.equal(bsa.hosted_refresh_required, false);

  const calls = [];
  const receipt = runRefreshCommands({ first_class_artifacts: [bsa] }, {
    rail: "hosted",
    artifactIds: ["bsa-calendar"],
    root: ROOT,
    now: WAREHOUSE_RUN_AT,
    deliveryOwners: new Map(),
    dependentMaterializers: false,
    spawn(_executable, args) {
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.deepEqual(calls, []);
  const skipped = receipt.commands.find((row) => row.artifact_paths?.includes("site/data/bsa_calendar.json"));
  assert.equal(skipped?.status, "skipped");
  assert.match(skipped?.reason || "", /hosted_refresh_required: false/);
});

test("keyword search gets the shared procurement read model from pinned inputs when a calendar refresh runs alone", () => {
  const KEYWORD = "tools/build_keyword_search_index.mjs";
  const MODEL = "site/data/shared_procurement_read_model.json";
  const ROWS = "site/data/procurement_browse_rows.json";
  for (const mode of ["absent", "present", "build-fails"]) {
    withTempDirSync("calendar-keyword-input", (root) => {
      const registry = canonical();
      registry.first_class_artifacts = registry.first_class_artifacts.filter(({ id }) => id === "bsa-calendar");
      fixtureJson(root, "ops/first-class-refresh/committed-read-models.json",
        JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8")));
      fixtureJson(root, ROWS, { fixture: "tracked browse rows" });
      if (mode === "present") fixtureJson(root, MODEL, { fixture: "retained model" });
      const hydrate = pinnedInputs(root, {
        "procurement-spine-sources": { [SPINE]: seed },
        "ocp-awards-warehouse-lookup": { [AWARDS_INPUT]: { rows: [] } },
        "analytics-payments": { [PAYMENTS_INPUT]: { rows: [] } },
        "analytics-registered-contracts": { [REGISTERED_INPUT]: { rows: [] } },
      });
      const calls = [];
      const receipt = runRefreshCommands(registry, {
        root, now: WAREHOUSE_RUN_AT, deliveryOwners: new Map(),
        spawn(executable, [file, ...args]) {
          const tool = file.slice(root.length + 1);
          calls.push(tool);
          if (tool === HYDRATE) return hydrate(executable, [file, ...args]);
          if (tool === SHARED) {
            for (const input of [SPINE, AWARDS_INPUT, PAYMENTS_INPUT, REGISTERED_INPUT]) {
              assert.ok(existsSync(join(root, input)), `${input} must be staged before the read model builds`);
            }
            if (mode === "build-fails") return { status: 9 };
            fixtureJson(root, MODEL, { fixture: "built model" });
            fixtureJson(root, ROWS, { rows: [] });
            fixtureJson(root, "site/data/shared_procurement_read_model/shard-000.json", { rows: [] });
          }
          if (tool === KEYWORD) assert.ok(existsSync(join(root, MODEL)), "keyword search reads the procurement read model");
          return { status: 0 };
        },
      });
      const keyword = receipt.commands.find(({ command }) => command[1] === KEYWORD);
      if (mode === "build-fails") {
        assert.equal(receipt.status, "partial");
        assert.equal(calls.includes(KEYWORD), false);
        assert.equal(keyword.status, "skipped");
        assert.equal(keyword.blocked_by, "contracts-procurement-rows");
      } else {
        assert.equal(receipt.status, "succeeded", mode);
        assert.equal(keyword.status, "succeeded", mode);
        assert.equal(calls.includes(SHARED), mode === "absent", mode);
        if (mode === "absent") assert.ok(calls.indexOf(SHARED) < calls.indexOf(KEYWORD));
      }
      // A staged read input never reaches publication; a retained one stays.
      assert.equal(existsSync(join(root, MODEL)), mode === "present", mode);
      assert.deepEqual(JSON.parse(readFileSync(join(root, ROWS), "utf8")), { fixture: "tracked browse rows" }, mode);
      assert.equal(existsSync(join(root, "site/data/shared_procurement_read_model")), false, mode);
      for (const input of [SPINE, AWARDS_INPUT, PAYMENTS_INPUT, REGISTERED_INPUT]) {
        assert.equal(existsSync(join(root, input)), false, `${mode}: ${input}`);
      }
    });
  }
});
