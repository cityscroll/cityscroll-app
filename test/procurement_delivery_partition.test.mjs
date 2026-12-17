/**
 * The hosted Pages rails (scheduled, push and manual refresh) do not own the
 * procurement release group. These checks hold the partition by delivery owner
 * against the shipped registries, not a fixture.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildScheduledRefreshPlan,
  partitionByDeliveryOwner,
  releaseGroupDeliveryOwners,
  runRefreshCommands,
} from "../tools/first_class_refresh.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => JSON.parse(readFileSync(path.join(REPO, relative), "utf8"));
const registry = read("site/data/source_contracts.json");
const r2Registry = read("ops/first-class-refresh/r2-data-plane-datasets.json");
const PILOT_IDS = ["contracts-award-links", "contracts-procurement-query", "contracts-procurement-rows"];
const PILOT_COMMANDS = ["tools/build_money_award_links.mjs", "tools/build_shared_procurement_read_model.mjs"];

test("the pilot's source and generated cohort are release-group owned; every other family keeps its legacy owner", () => {
  const owners = releaseGroupDeliveryOwners(registry, r2Registry);
  assert.deepEqual([...owners.keys()].sort(), PILOT_IDS);
  assert.deepEqual([...new Set(owners.values())], ["r2-release-group:procurement"]);

  const partition = partitionByDeliveryOwner(registry, r2Registry);
  assert.equal(partition.legacy.length + PILOT_IDS.length, registry.first_class_artifacts.length, "nothing else leaves the legacy list");
  assert.equal(partition.legacy.some((artifact) => PILOT_IDS.includes(artifact.id)), false);
  // The upstream the award links depend on is a separate family with its own cutover.
  assert.ok(partition.legacy.some((artifact) => artifact.id === "contracts-nycha-awarded-contracts"));
  // The generated cohort is exactly what the registry publishes as the group's datasets.
  const generated = new Set(r2Registry.datasets
    .filter((dataset) => r2Registry.release_groups.procurement.members.some((member) => member.dataset_id === dataset.dataset_id))
    .flatMap((dataset) => dataset.paths));
  assert.ok(generated.has("site/data/shared_procurement_read_model.json"));
  assert.ok(generated.has("site/data/money_award_links.json"));
});

test("with no release group declared nothing is partitioned", () => {
  assert.equal(releaseGroupDeliveryOwners(registry, { release_groups: {} }).size, 0);
  const plan = buildScheduledRefreshPlan(registry);
  assert.equal(plan.release_group_owned, undefined);
  assert.equal(plan.groups.flatMap((group) => group.artifacts).length, registry.first_class_artifacts.length);
});

test("the hosted plan omits the cohort and names its owner", () => {
  const plan = buildScheduledRefreshPlan(registry, { r2Registry });
  const scheduled = plan.groups.flatMap((group) => group.artifacts);
  assert.equal(scheduled.length + PILOT_IDS.length, registry.first_class_artifacts.length);
  for (const stage of plan.groups.flatMap((group) => group.stages)) {
    for (const command of stage.commands) {
      assert.equal(PILOT_COMMANDS.some((tool) => JSON.stringify(command).includes(tool)), false, JSON.stringify(command));
    }
  }
  assert.equal(plan.release_group_owned.length, 1);
  assert.equal(plan.release_group_owned[0].owner, "r2-release-group:procurement");
  assert.equal(plan.release_group_owned[0].hosted_rail_acquisition, false);
  assert.deepEqual(plan.release_group_owned[0].artifacts.sort(), [
    "site/data/money_award_links.json",
    "site/data/procurement_browse_query.json",
    "site/data/procurement_browse_rows.json",
  ]);
});

test("hosted refresh runs never execute the cohort's commands, and the warehouse rail still does", () => {
  const ran = (rail) => {
    const calls = [];
    const receipt = runRefreshCommands(registry, {
      root: REPO,
      now: "2026-12-01T12:00:00.000Z",
      all: true,
      rail,
      stdio: "pipe",
      spawn(_command, args) { calls.push(args[0]); return { status: 0 }; },
    });
    return { calls, receipt };
  };
  const hosted = ran("hosted");
  const mentionsPilot = (calls) => calls.filter((call) => PILOT_COMMANDS.some((tool) => call.endsWith(tool)));
  assert.deepEqual(mentionsPilot(hosted.calls), []);
  assert.ok(hosted.calls.length > 10, "the legacy families are still refreshed on the hosted rail");
  const skipped = hosted.receipt.commands.filter((row) => row.delivery_owner === "r2-release-group:procurement");
  assert.ok(skipped.length >= 2 && skipped.every((row) => row.status === "skipped"));
  assert.ok(skipped.some((row) => row.kind === "acquisition") && skipped.some((row) => row.kind === "dependent-materializer"),
    "a legacy family's dependent step that would rebuild the cohort is skipped too");
  assert.match(skipped[0].reason, /neither acquires nor commits/);
  assert.ok(skipped.flatMap((row) => row.artifact_paths).includes("site/data/money_award_links.json"));

  const warehouse = ran("all");
  assert.ok(mentionsPilot(warehouse.calls).length >= 2, "the warehouse-backed rail still builds the cohort");
});

test("the scheduled refresh hydrates the activated group before any hosted reader runs", () => {
  // The hosted rail neither acquires nor rebuilds the cohort, but hosted
  // dependent builders still read its files (the keyword search index opens
  // site/data/shared_procurement_read_model.json), and those tracked copies
  // left Git. The workflow must hydrate the activated group into its
  // disposable checkout before acquisition and before the rebuild.
  const workflow = readFileSync(path.join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  const invocation = "node tools/hydrate_procurement_release.mjs --group-id head --disposable-tree";
  const hydrateAt = workflow.indexOf(invocation);
  assert.ok(hydrateAt > 0, "the refresh workflow must hydrate the procurement release group");
  const acquireAt = workflow.indexOf('node tools/first_class_refresh.mjs "$mode"');
  const rebuildAt = workflow.indexOf("rebuild-committed-read-models.mjs");
  assert.ok(acquireAt > hydrateAt, "hydration must precede the hosted acquisition and builders");
  assert.ok(rebuildAt > hydrateAt, "hydration must precede the committed read-model rebuild");
  const deriveWrite = "node tools/build_shared_procurement_read_model.mjs --derived-only\n";
  const deriveCheck = "node tools/build_shared_procurement_read_model.mjs --derived-only --check";
  const deriveAt = workflow.indexOf(deriveWrite);
  const checkAt = workflow.indexOf(deriveCheck);
  assert.ok(deriveAt > hydrateAt, "pinned Browse inputs are derived after hydration");
  assert.ok(checkAt > deriveAt, "the derived inputs are checked after they are written");
  assert.ok(acquireAt > checkAt, "hosted acquisition starts only after the pinned inputs check");
  const deriveStepStart = workflow.lastIndexOf("- name:", deriveAt);
  const deriveStepEnd = workflow.indexOf("- name:", deriveAt);
  const deriveStep = workflow.slice(deriveStepStart, deriveStepEnd);
  assert.match(deriveStep, /Derive and verify pinned Browse inputs/);
  assert.doesNotMatch(deriveStep, /secrets\.|--store-dir|--origin/);

  // The read is anonymous: the step names no credential, store, or alternate
  // origin, so it can only read the public group routes.
  const stepStart = workflow.lastIndexOf("- name:", hydrateAt);
  const stepEnd = workflow.indexOf("- name:", hydrateAt);
  const step = workflow.slice(stepStart, stepEnd);
  assert.match(step, /Hydrate the activated procurement release group/);
  assert.match(step, /--match-checkout-inputs/, "hydration selects a group whose sealed inputs match the checkout");
  assert.doesNotMatch(step, /secrets\.|--store-dir|--origin/);
});

test("the build action keeps an empty group off, and the Pages workflow pins the active group unless a variable overrides it", () => {
  const action = readFileSync(path.join(REPO, ".github/actions/build-site/action.yml"), "utf8");
  assert.match(action, /procurement-group-id:[\s\S]*?default: ""/);
  assert.match(action, /CITYSCROLL_PROCUREMENT_GROUP_ID: \$\{\{ inputs\.procurement-group-id \}\}/);
  const workflow = readFileSync(path.join(REPO, ".github/workflows/deploy-cloudflare-pages.yml"), "utf8");
  assert.match(workflow, /procurement-group-id: \$\{\{ vars\.CITYSCROLL_PROCUREMENT_GROUP_ID \|\| 'head' \}\}/);
  assert.match(workflow, /\.artifacts\/procurement-release-input-receipt\.json/);
  const wrangler = readFileSync(path.join(REPO, "worker/wrangler.toml"), "utf8");
  assert.match(wrangler, /DATA_PLANE_GROUP_READS\s*=\s*"true"/, "the group route is on");
  assert.match(wrangler, /PROCUREMENT_GROUP_READS\s*=\s*"true"/, "the contracts API reader is on (step 3b); the Pages variable is set separately");
});
