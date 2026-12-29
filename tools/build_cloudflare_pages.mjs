#!/usr/bin/env node

import { pinMode } from "./lib/pinned_object_cache.mjs";
import { previousCode, stampStaticAssets } from "./stamp_static_assets.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { resolveActiveProcurementGroup } from "./lib/procurement_build_group.mjs";
import {
  mergeProcurementInputEvidence,
  mergeResidentSnapshotRefreshEvidence,
} from "./lib/resident_snapshot_refresh_receipt.mjs";

const scriptRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = dirname(scriptRoot);
let timingReceiptPath = null;
let timingStartedAt = 0;
const timingStages = [];

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "refresh-decision-outcomes" || key === "refresh-resident-snapshots") {
      result[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    result[key] = value;
    index += 1;
  }
  return result;
}

function writeTimingReceipt(result = "running") {
  if (!timingReceiptPath) return;
  mkdirSync(dirname(timingReceiptPath), { recursive: true });
  writeFileSync(timingReceiptPath, `${JSON.stringify({
    schema: "cityscroll.pages_build_timing.v1",
    result,
    elapsed_ms: Math.round(performance.now() - timingStartedAt),
    stages: timingStages,
  }, null, 2)}\n`);
}

function run(command, args, cwd, stage = command) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const startedAt = performance.now();
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  timingStages.push({
    stage,
    command,
    duration_ms: Math.round(performance.now() - startedAt),
    result: result.error ? "environment-error" : result.status === 0 ? "pass" : "fail",
  });
  writeTimingReceipt(result.error || result.status !== 0 ? "fail" : "running");
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function runNode(sourceDir, tool, args = []) {
  run(process.execPath, [join(sourceDir, "tools", tool), ...args], sourceDir, tool);
}

function runPython(sourceDir, tool, args = []) {
  run("python3", [join(sourceDir, "tools", tool), ...args], sourceDir, tool);
}

function appendOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

const args = parseArgs(process.argv.slice(2));
const sourceDir = resolve(repositoryRoot, args["source-dir"] || ".");
const siteDir = resolve(repositoryRoot, args["site-dir"] || "_site");
const refresh = Boolean(args["refresh-decision-outcomes"]);
const refreshResidentSnapshots = Boolean(args["refresh-resident-snapshots"]);
const commitSha = args["commit-sha"] || "";
let residentSnapshotRefreshEvidence = null;
let firstClassFreshnessReport = null;
let procurementInputReceipt = null;
// One immutable procurement release group is the build's data input. An empty
// id keeps the committed copy, which is what continuous integration does. The
// production Pages workflow passes `head` unless a repository variable names
// one group; `head` is resolved once below to that concrete id.
let procurementGroup = (args["procurement-group"] || process.env.CITYSCROLL_PROCUREMENT_GROUP_ID || "").trim();
timingReceiptPath = args["timing-receipt"]
  ? resolve(sourceDir, args["timing-receipt"])
  : (process.env.CITYSCROLL_BUILD_TIMING_RECEIPT ? resolve(sourceDir, process.env.CITYSCROLL_BUILD_TIMING_RECEIPT) : null);
timingStartedAt = performance.now();
writeTimingReceipt();

// Architecture fitness runs before any generated artifact. A production build
// must never be the first place a resident live-data dependency is discovered.
runNode(sourceDir, "no_live_external_reads.mjs", ["--check"]);
// Meetings releases are pinned per dataset. Restore them before geography or
// any derived step reads the retired trees. Bytes that already match the pin
// are left in place.
runNode(sourceDir, "hydrate_meetings_release.mjs", [
  "--source-dir", sourceDir,
  "--disposable-tree",
]);
// Contracts and awards releases are pinned per dataset. Restore them before
// any derived step reads the retired trees. Bytes that already match the pin
// are left in place.
runNode(sourceDir, "hydrate_contracts_awards_release.mjs", [
  "--source-dir", sourceDir,
  "--disposable-tree",
]);
// Organization, entity, and geography releases are pinned per dataset.
// Restore them before geography or any derived step reads the retired trees.
runNode(sourceDir, "hydrate_org_entity_geo_release.mjs", [
  "--source-dir", sourceDir,
  "--disposable-tree",
]);
// Lookup-tail releases are pinned per dataset. Restore them before geography
// or any derived step reads the retired trees.
//
// The pin also names the notice-subject buckets, which a build from the
// committed inputs rewrites in the shared procurement read model step below.
// A cached read model arrives with those rewritten buckets and the check
// receipt that lists their digests. Replacing them with the release's bytes
// made the receipt probe decline and rebuild the model it had just been given.
// Such a build keeps the buckets that receipt vouches for. The probe still
// checks every input, generator module and output digest before it skips the
// rebuild, and a declined probe rewrites the buckets, so the build ends with
// the generator's buckets either way. A build that derives from a release
// group, refreshes resident snapshots or holds pinned outputs takes the
// release's bytes.
const lookupTailArgs = ["--source-dir", sourceDir, "--disposable-tree"];
if (!procurementGroup && !refreshResidentSnapshots && process.env.CITYSCROLL_HOLD_PINNED_OUTPUTS !== "1") {
  lookupTailArgs.push("--keep-generated", ".artifacts/procurement-read-model-check.json");
}
runNode(sourceDir, "hydrate_lookup_tail_release.mjs", lookupTailArgs);
// The facility-history release is owned by the data plane and fetched once at
// build time as exact bytes. A failed or corrupt read keeps the last verified
// copy; with no copy yet the facility-search artifact stays an honest absence.
runNode(sourceDir, "hydrate_facility_history_release.mjs", [
  ...(pinMode() === "offline" ? ["--offline"] : []),
  "--source-dir", sourceDir,
  "--keep-last-good",
  "--allow-missing",
  "--commit-sha", commitSha || process.env.GITHUB_SHA || "",
]);
runNode(sourceDir, "build_facility_search_consumer.mjs", [
  "--source-dir", sourceDir,
  "--commit-sha", commitSha || process.env.GITHUB_SHA || "",
  "--keep-last-good",
  "--allow-missing",
]);
runNode(sourceDir, "build_geocoder_address_index.mjs", ["--check"]);
runNode(sourceDir, "build_bbl_mappluto_centroids.mjs", ["--check"]);
runNode(sourceDir, "build_land_project_catalog.mjs", ["--check"]);
runNode(sourceDir, "build_land_place_membership.mjs", ["--check"]);
runNode(sourceDir, "land_place_refresh.mjs", ["--check"]);
runNode(sourceDir, "build_land_project_map_points.mjs", ["--check"]);
runNode(sourceDir, "build_land_authority_summary.mjs", ["--check"]);

// Hydrate the pinned procurement group into this build's disposable input tree
// before any derived step reads it. Every byte is digest-checked and the group
// schema, vintage and shard coverage are validated; an expired, incompatible or
// unreadable group stops the build as a data condition (exit 3), and is never
// repaired by acquiring from a publisher. `head` with no local store reads the
// public activation pointer once and hydrates that concrete group, so the
// receipt names the group that was active at build start.
const storeDir = args["procurement-store-dir"] || process.env.CITYSCROLL_PROCUREMENT_STORE_DIR || "";
const origin = args["procurement-origin"] || process.env.CITYSCROLL_PROCUREMENT_ORIGIN || "";
if (procurementGroup === "head" && !storeDir) {
  try {
    const resolved = await resolveActiveProcurementGroup({
      origin: origin || undefined,
      fetchImpl: globalThis.fetch,
    });
    console.log(`procurement activation pointer ${resolved.groupId} is the build input`);
    procurementGroup = resolved.groupId;
  } catch (error) {
    console.error(`procurement activation pointer: ${error instanceof Error ? error.message : error}`);
    process.exit(3);
  }
}
if (procurementGroup) {
  const procurementReceiptPath = join(sourceDir, ".artifacts", "procurement-release-input-receipt.json");
  const hydrateArgs = [
    "--source-dir", sourceDir,
    "--group-id", procurementGroup,
    "--disposable-tree",
    "--receipt-out", procurementReceiptPath,
  ];
  // Decouple code deployment from upstream data freshness (stale-while-revalidate):
  // integrity, schema, digest, and shard-coverage checks remain strictly enforced,
  // while age past hard_maximum_age_hours records a stale warning on the receipt and
  // surfaces in the Data Health / runtime freshness caveat instead of blocking deploys.
  if (!refreshResidentSnapshots) hydrateArgs.push("--allow-stale");
  if (storeDir) hydrateArgs.push("--store-dir", storeDir);
  else if (origin) hydrateArgs.push("--origin", origin);
  const appCommit = /^[a-f0-9]{40}$/.test(commitSha) ? commitSha : (process.env.GITHUB_SHA || "");
  if (/^[a-f0-9]{40}$/.test(appCommit)) hydrateArgs.push("--app-commit", appCommit);
  runNode(sourceDir, "hydrate_procurement_release.mjs", hydrateArgs);
  procurementInputReceipt = JSON.parse(readFileSync(procurementReceiptPath, "utf8"));
}

// The source-contract registry is also the canonical inventory for first-class
// resident artifacts. Emit the cadence/dependency plan from it on every build
// so workflows never acquire a separate handwritten refresh list.
const firstClassPlanPath = join(sourceDir, ".artifacts", "first-class-refresh-plan.json");
const firstClassRefreshReceiptPath = join(sourceDir, ".artifacts", "first-class-refresh-receipt.json");
const firstClassReportPath = join(sourceDir, "site", "data", "first_class_freshness_report.json");
runNode(sourceDir, "first_class_refresh.mjs", [
  "--check-registry",
  "--write-plan",
  "--plan-out", firstClassPlanPath,
]);
runNode(sourceDir, "build_product_updates.mjs", ["--check"]);

if (refresh) {
  runNode(sourceDir, "build_batch_precompute_snapshots.mjs", ["--land-only"]);
  runNode(sourceDir, "build_meeting_outcomes_snapshot.mjs");
  run(process.execPath, [
    "--test",
    join(sourceDir, "test/batch_precompute_snapshots.test.mjs"),
    join(sourceDir, "test/zap_outcomes.test.mjs"),
    join(sourceDir, "test/meeting_outcomes_static.test.mjs"),
  ], sourceDir, "refresh-decision-outcome-tests");
}

// Refresh the Contracts (Money) resident snapshot from its live acquisition
// before the derived-JSON boundary rebuilds every declared downstream
// artifact from it. A failed acquisition exits the process here (see run()),
// well before any deployment step, and the freshness guard rejects a snapshot
// whose vintage did not actually advance so a broken acquisition can never
// pass as a refresh.
if (refreshResidentSnapshots) {
  runNode(sourceDir, "build_batch_precompute_snapshots.mjs", ["--money-only"]);
  const moneySnapshotPath = join(sourceDir, "site", "data", "money_default_open.json");
  const freshnessEvidencePath = join(sourceDir, ".artifacts", "contracts-snapshot-freshness.json");
  runNode(sourceDir, "check_money_snapshot_freshness.mjs", [
    "--snapshot", moneySnapshotPath,
    "--evidence-out", freshnessEvidencePath,
  ]);
  residentSnapshotRefreshEvidence = JSON.parse(readFileSync(freshnessEvidencePath, "utf8"));
  // Run every other due acquisition and owning builder in registry order. A
  // failed publisher is recorded and isolated here; the hard-age guard below
  // decides whether its last-known-good artifact is still safe to deploy.
  // The build host is GitHub-hosted egress, so it uses the hosted rail:
  // artifacts whose publisher refuses that egress (hosted_refresh_required
  // false in the registry) are skipped rather than measured through a refused
  // read, and the hard-age guard below keeps judging their committed vintage.
  runNode(sourceDir, "first_class_refresh.mjs", [
    "--run-due",
    "--rail", "hosted",
    "--tier", "tier1",
    "--receipt-out", firstClassRefreshReceiptPath,
  ]);
}

// Rebuild the shared freshness seam after acquisition so source-health and
// first-class artifact reports describe the same release attempt.
// The release evaluates receipt age at build time. Preserve each source's own
// observation clock; only the evaluation clock advances, so stale sources
// remain stale instead of making the generated receipt itself weeks old.
const sourceHealthEvaluationAt = new Date().toISOString();
runNode(sourceDir, "build_source_health_observations.mjs", ["--as-of", sourceHealthEvaluationAt]);
runNode(sourceDir, "build_source_health_observations.mjs", ["--check", "--as-of", sourceHealthEvaluationAt]);
runNode(sourceDir, "build_source_health_public_projection.mjs");
runNode(sourceDir, "build_source_health_public_projection.mjs", ["--check"]);

const graphTool = join(sourceDir, "tools", "data_source_graph.mjs");
if (existsSync(graphTool)) {
  const docsDir = join(sourceDir, "docs");
  runNode(sourceDir, "data_source_graph.mjs", ["--output-dir", docsDir]);
  runNode(sourceDir, "data_source_graph.mjs", ["--check", "--output-dir", docsDir]);
  appendOutput("data-source-graph-dir", docsDir);
  const cycleReceipt = join(sourceDir, ".artifacts", "desk-health-publication-cycle.json");
  const observationAt = process.env.DESK_PUBLICATION_OBSERVATION_AT
    || new Date().toISOString(); // determinism-lint: allow clock pages-build observation stamp only outside check
  const cycleArgs = [
    "--from-graph", join(docsDir, "data-source-graph.json"),
    "--write", cycleReceipt,
    "--run-id", process.env.GITHUB_RUN_ID || commitSha || "local-build",
    "--result", "succeeded",
    "--now", observationAt,
  ];
  if (process.env.GITHUB_EVENT_NAME) cycleArgs.push("--event", process.env.GITHUB_EVENT_NAME);
  runNode(sourceDir, "desk_health_publication_cycle.mjs", cycleArgs);
  appendOutput("desk-health-publication-cycle", cycleReceipt);
}

const derivedArgs = ["--source-dir", sourceDir];
if (timingReceiptPath) derivedArgs.push("--timing-receipt", `${timingReceiptPath}.derived.json`);
runNode(sourceDir, "derived_json_build_boundary.mjs", derivedArgs);
const servedVintagesPath = ".artifacts/procurement-served-vintages.json";
if (procurementGroup || refreshResidentSnapshots) {
  runNode(sourceDir, "procurement_group_vintage.mjs", ["--write", servedVintagesPath]);
}
const freshnessReportArgs = [
  "--write-report",
  "--report-out", firstClassReportPath,
  "--deployment-identity", commitSha || process.env.GITHUB_SHA || "local-build",
];
if (procurementGroup || refreshResidentSnapshots) {
  freshnessReportArgs.push("--served-vintages", servedVintagesPath);
}
if (existsSync(firstClassRefreshReceiptPath)) {
  freshnessReportArgs.push("--receipt", firstClassRefreshReceiptPath);
}
if (refreshResidentSnapshots) freshnessReportArgs.push("--check-production", "--tier", "tier1");
runNode(sourceDir, "first_class_refresh.mjs", freshnessReportArgs);
firstClassFreshnessReport = JSON.parse(readFileSync(firstClassReportPath, "utf8"));
// The derived boundary builds the page from the previous report; rebuild it
// once more from this release's report before copying the public tree.
runNode(sourceDir, "build_data_health_page.mjs");
// Measure the published payload here, where the refresh boundary has just
// finished regenerating it. The same guard runs again over the built payload
// below; running it against the source first means a refreshed data artifact
// that outgrew the Pages per-file limit fails on the artifact that grew,
// before the rest of the build, instead of at the end of it.
runNode(sourceDir, "check_pages_bundle_sizes.mjs", ["--source-dir", sourceDir]);
if (existsSync(join(sourceDir, "tools", "build_url_migration_map.mjs"))) {
  runNode(sourceDir, "build_url_migration_map.mjs", ["--check"]);
}

const standards = [
  ["python", "test/standards/civic_token_contract.py", []],
  ["node", "tools/build_land_upcoming_hearings.mjs", ["--check"]],
  ["node", "warehouse/scripts/dcas_vehicle_auctions.mjs", ["--check"]],
  ["node", "tools/check_public_payload_integrity.mjs", []],
  // A pinned R2 procurement group was built from newer warehouse sources than the
  // git checkout; still verify served counts, artifact hashes, and index coherence,
  // skipping only the git-source fingerprint check.
  ["node", "tools/check_procurement_index_coherence.mjs", procurementGroup ? ["--skip-source-fingerprint"] : []],
];
for (const [kind, path, toolArgs] of standards) {
  const absolutePath = join(sourceDir, path);
  if (!existsSync(absolutePath)) continue;
  if (kind === "python") run("python3", [absolutePath, ...toolArgs], sourceDir);
  else run(process.execPath, [absolutePath, ...toolArgs], sourceDir);
}

runNode(sourceDir, "build_public_site.mjs", ["--source-dir", sourceDir, "--site-dir", siteDir]);
if (procurementInputReceipt) {
  // The app commit and the exact input group/digest travel in the existing
  // generation-output receipt, which the release-surface check already requires.
  const generationReceiptPath = join(sourceDir, ".artifacts", "generation-output-receipt.json");
  if (existsSync(generationReceiptPath)) {
    const generationReceipt = JSON.parse(readFileSync(generationReceiptPath, "utf8"));
    writeFileSync(generationReceiptPath, `${JSON.stringify(mergeProcurementInputEvidence(generationReceipt, procurementInputReceipt), null, 2)}\n`);
  }
}
if (residentSnapshotRefreshEvidence || firstClassFreshnessReport) {
  // Record the resident-snapshot refresh in the existing generation-output
  // receipt (already a required release-surface stage) rather than a parallel
  // receipt: build_public_site.mjs just (re)wrote it for this same build.
  const generationReceiptPath = join(sourceDir, ".artifacts", "generation-output-receipt.json");
  if (existsSync(generationReceiptPath)) {
    const generationReceipt = JSON.parse(readFileSync(generationReceiptPath, "utf8"));
    const evidence = {
      ...(residentSnapshotRefreshEvidence ? { contracts: residentSnapshotRefreshEvidence } : {}),
      ...(firstClassFreshnessReport ? { first_class: firstClassFreshnessReport } : {}),
    };
    const meetingOutcomesReceiptPath = join(sourceDir, ".artifacts", "meeting-outcomes-refresh-receipt.json");
    const meetingOutcomesRefresh = existsSync(meetingOutcomesReceiptPath)
      ? JSON.parse(readFileSync(meetingOutcomesReceiptPath, "utf8"))
      : null;
    const mergedBase = mergeResidentSnapshotRefreshEvidence(generationReceipt, evidence);
    const merged = meetingOutcomesRefresh
      ? { ...mergedBase, meeting_outcomes_refresh: meetingOutcomesRefresh }
      : mergedBase;
    writeFileSync(generationReceiptPath, `${JSON.stringify(merged, null, 2)}\n`);
  }
}
runNode(sourceDir, "hydrate_application_runtime_release.mjs", [
  "--source-dir", sourceDir,
  "--disposable-tree",
  "--overlay-site-dir", siteDir,
]);
runNode(sourceDir, "check_client_module_assets.mjs", ["--site-dir", siteDir]);
runNode(sourceDir, "check_pages_bundle_sizes.mjs", ["--site-dir", siteDir]);
const releaseId = /^[a-f0-9]{40}$/.test(commitSha)
  ? commitSha
  : (process.env.GITHUB_SHA && /^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA) ? process.env.GITHUB_SHA : "");
if (releaseId) {
  writeFileSync(join(siteDir, "data", "performance-release.json"), `${JSON.stringify({
    schema: "cityscroll.performance.release.v1",
    release_id: releaseId,
  }, null, 2)}\n`);
}
runPython(sourceDir, "stamp_i18n_assets.py", ["--site-root", siteDir, "--stamp"]);
runPython(sourceDir, "../test/standards/i18n_refs.py", ["--root", siteDir, "--built"]);

stampStaticAssets(siteDir, {
  previous: await previousCode(),
  now: Date.parse(process.env.DESK_PUBLICATION_STARTED_AT || "1970-01-01T00:00:00Z"),
  cartoKey: process.env.CARTO_BASEMAP_API_KEY,
});
runNode(sourceDir, "check_pages_bundle_sizes.mjs", ["--site-dir", siteDir]);
runPython(sourceDir, "verify_public_artifact.py", ["--site-root", siteDir]);
writeTimingReceipt("pass");
console.log(`Cloudflare Pages artifact ready at ${siteDir}`);
