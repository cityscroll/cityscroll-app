/**
 * A warehouse tree is hydrated as a consumer and then has to become the
 * producer of the next procurement release group. These checks run the real
 * producer entry point, refresh graph, model builder, staging, promotion and
 * hydration against a miniature warehouse tree and a local store: no
 * publisher, no analytical catalog and no remote bucket is contacted, and
 * every instant is fixed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { combineSharedProcurementReadModel } from "../site/procurement_read_model_shards.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { derivePinnedInputsFromHydratedGroup } from "../tools/build_shared_procurement_read_model.mjs";
import { releaseGroupProducerArtifactIds } from "../tools/first_class_refresh.mjs";
import { createStoreTransport, hydrateProcurementRelease } from "../tools/hydrate_procurement_release.mjs";
import { promoteReleaseGroup, stageReleaseGroup } from "../tools/lib/data_release_group.mjs";
import {
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
  attachKeywordCoherenceReceipt,
  checkProcurementIndexCoherence,
  sha256Bytes,
} from "../tools/lib/procurement_index_coherence.mjs";
import {
  INPUT_RECEIPT_PATH,
  INPUT_RECEIPT_SCHEMA,
  R2_REGISTRY_PATH,
  assertProcurementSourceCohort,
  inspectHydratedInput,
  readHydratedInput,
  treeInputDigest,
} from "../tools/lib/procurement_release_input.mjs";
import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import {
  PRODUCER_REBUILD_RECEIPT_PATH,
  retireHydratedInputForProducer,
} from "../tools/rebuild_procurement_release_group.mjs";
import {
  AWARDS,
  CHECKBOOK,
  LINKS,
  LINKS_PATH,
  MODEL,
  PAYMENTS,
  PRODUCER,
  REGISTERED,
  writeWarehouseTree,
} from "./helpers/procurement_producer_fixture.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = JSON.parse(readFileSync(path.join(REPO, R2_REGISTRY_PATH), "utf8"));
const SOURCE_CONTRACTS = JSON.parse(readFileSync(path.join(REPO, "site/data/source_contracts.json"), "utf8"));
const CHANNEL = "staging";
const COMMIT = "c".repeat(40);
// The pinned inputs are four days old. Producer runs follow at the six-hour cadence.
const PINNED_AT = "2026-12-10T22:24:26.058Z";
const RUNS = ["2026-12-14T05:15:00.000Z", "2026-12-14T11:15:00.000Z", "2026-12-14T17:15:00.000Z", "2026-12-14T23:15:00.000Z"];
const minutesAfter = (at, minutes) => new Date(Date.parse(at) + minutes * 60_000);

function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-producer-rebuild-"));
  return {
    dir,
    storeDir: path.join(dir, "store"),
    store: createLocalObjectStore(path.join(dir, "store")),
    locks: path.join(dir, "locks"),
    tree: (name) => writeWarehouseTree(path.join(dir, name), { pinnedAt: PINNED_AT }),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const bytesOf = (root, relative) => readFileSync(path.join(root, relative));
const digestOf = (root, relative) => sha256Bytes(bytesOf(root, relative));

function fixtureEnv(root, at, extra = {}) {
  return {
    ...process.env,
    PRODUCER_FIXTURE_RUN_AT: at,
    PRODUCER_FIXTURE_LOG: path.join(root, ".artifacts/fixture-commands.log"),
    ...extra,
  };
}

function commandLog(root) {
  const file = path.join(root, ".artifacts/fixture-commands.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

/** One command of the tree, as the refresh graph or an operator would spawn it. */
function runCommand(root, relative, at, { args = [], env = {} } = {}) {
  mkdirSync(path.join(root, ".artifacts"), { recursive: true });
  rmSync(path.join(root, ".artifacts/fixture-commands.log"), { force: true });
  return spawnSync(process.execPath, [path.join(root, relative), ...args], {
    cwd: root, encoding: "utf8", env: fixtureEnv(root, at, env),
  });
}

/** The producer entry point, exactly as the orchestrator invokes it. */
function produce(root, at, { serial, env = {} } = {}) {
  const result = runCommand(root, PRODUCER, at, {
    args: ["--now", at, "--receipt-out", PRODUCER_REBUILD_RECEIPT_PATH],
    env: { PRODUCER_FIXTURE_SERIAL: String(serial), ...env },
  });
  const file = path.join(root, PRODUCER_REBUILD_RECEIPT_PATH);
  return {
    status: result.status,
    stderr: result.stderr,
    receipt: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null,
    log: commandLog(root),
  };
}

/** The publisher's own order: source-cohort proof, stage with every member check, then promote. */
async function stageAndPromote(s, root, at) {
  assertProcurementSourceCohort(root);
  const staged = await stageReleaseGroup({
    store: s.store, rootDir: root, registry: REGISTRY, groupName: "procurement",
    producerCommit: COMMIT, runId: `fixture-${at}`, now: () => minutesAfter(at, 20),
  });
  const promoted = await promoteReleaseGroup({
    store: s.store, groupName: "procurement", groupId: staged.group_id, channel: CHANNEL,
    lockDir: s.locks, now: () => minutesAfter(at, 25), appCommit: COMMIT, writer: "fixture",
  });
  return { staged, promoted };
}

/** What a consumer does: read the active group back through the group routes and prove every byte. */
async function hydrate(s, root, at) {
  const receipt = await hydrateProcurementRelease({
    sourceDir: root,
    groupId: "head",
    transport: createStoreTransport(s.storeDir, { channel: CHANNEL }),
    now: () => Date.parse(at),
    appCommit: COMMIT,
    sourceKind: "store",
  });
  mkdirSync(path.join(root, ".artifacts"), { recursive: true });
  writeFileSync(path.join(root, INPUT_RECEIPT_PATH), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

/** The check a consumer build runs between the hydrated model and its keyword index. */
function keywordCoherence(root, receipt, { withoutCohort = false } = {}) {
  const manifest = JSON.parse(bytesOf(root, READ_MODEL_PATH));
  const readModel = combineSharedProcurementReadModel(manifest, manifest.shards
    .map((descriptor) => JSON.parse(bytesOf(root, path.join("site/data", descriptor.path)))));
  const documents = buildProcurementSearchDocuments(readModel).documents;
  const keywordIndex = attachKeywordCoherenceReceipt({
    readModel,
    keywordIndex: {
      schema: "cityscroll.keyword_search_index.v1",
      generated_at: readModel.generated_at,
      families: { procurements: { documents, coverage: [{ state: "matched", indexed_count: documents.length }] } },
    },
  });
  const { source_cohort: _cohort, ...unsealed } = readModel;
  return checkProcurementIndexCoherence({
    readModel: withoutCohort ? unsealed : readModel,
    keywordIndex,
    sourceCohort: withoutCohort ? null : manifest.source_cohort,
    hydratedGroup: { groupId: receipt.group_id, expectedGroupId: receipt.group_id },
    hydrationDigest: { expected: receipt.input_digest, actual: treeInputDigest(root) },
  });
}

/** A first group in the store, produced by an earlier run on another tree. */
async function seedActiveGroup(s) {
  const earlier = s.tree("earlier-producer");
  const first = produce(earlier, RUNS[0], { serial: 2 });
  assert.equal(first.status, 0, first.stderr);
  return (await stageAndPromote(s, earlier, RUNS[0])).staged.group_id;
}

test("the producer's artifacts are the group's members and the fresh inputs the model seals", () => {
  const ids = releaseGroupProducerArtifactIds(SOURCE_CONTRACTS, REGISTRY, "procurement");
  const byId = new Map(SOURCE_CONTRACTS.first_class_artifacts.map((artifact) => [artifact.id, artifact]));
  const commands = new Set(ids.flatMap((id) => [byId.get(id).acquisition_command[1], byId.get(id).builder_command[1]]));
  for (const member of REGISTRY.release_groups.procurement.members) {
    assert.ok(ids.includes(member.source_policy_id), `${member.dataset_id} is rebuilt by the producer`);
  }
  for (const command of [CHECKBOOK, AWARDS, REGISTERED, PAYMENTS, LINKS, MODEL]) {
    assert.ok(commands.has(command), `${command} runs in the producer rebuild`);
  }
  assert.ok(ids.length < SOURCE_CONTRACTS.first_class_artifacts.length / 4, "the producer does not run the whole refresh");
  assert.throws(() => releaseGroupProducerArtifactIds(SOURCE_CONTRACTS, REGISTRY, "no-such-group"), /names no first-class artifact/);
});

test("a hydrated tree left as a consumer either stops the model builder or silently derives the old group", async () => {
  const s = scratch();
  try {
    const groupA = await seedActiveGroup(s);
    const tree = s.tree("warehouse");
    assert.equal((await hydrate(s, tree, RUNS[1])).group_id, groupA);
    const hydratedModel = digestOf(tree, READ_MODEL_PATH);

    // The model builder alone finds a valid receipt and derives: no new model.
    const derived = runCommand(tree, MODEL, RUNS[1]);
    assert.equal(derived.status, 0, derived.stderr);
    assert.ok(commandLog(tree).includes("derived-from-hydrated-group"));
    assert.equal(digestOf(tree, READ_MODEL_PATH), hydratedModel, "the model is still the old group's bytes");

    // The cohort order that regressed: fresh award links first, then the model builder.
    assert.equal(runCommand(tree, LINKS, RUNS[1]).status, 0);
    const blocked = runCommand(tree, MODEL, RUNS[1]);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /no longer match its digest/);
    assert.equal(digestOf(tree, READ_MODEL_PATH), hydratedModel);
  } finally { s.done(); }
});

test("a cold hydrated tree produces, stages and promotes a new sealed group that a consumer reads back coherently", async () => {
  const s = scratch();
  try {
    const groupA = await seedActiveGroup(s);
    const tree = s.tree("warehouse");
    await hydrate(s, tree, RUNS[1]);
    const before = { model: digestOf(tree, READ_MODEL_PATH), links: digestOf(tree, LINKS_PATH), spine: digestOf(tree, SPINE_SOURCE_PATH) };

    const run = produce(tree, RUNS[1], { serial: 3 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.receipt.status, "rebuilt");
    assert.deepEqual(run.receipt.consumer_handoff, { state: "hydrated", group_id: groupA, retired: true });
    assert.equal(inspectHydratedInput(tree).state, "absent", "the producer tree carries no consumer receipt");
    assert.ok(!run.log.includes("derived-from-hydrated-group"));
    for (const command of [AWARDS, REGISTERED, PAYMENTS]) {
      assert.ok(run.log.indexOf(command) >= 0 && run.log.indexOf(command) < run.log.indexOf(MODEL), `${command} runs before the model`);
    }
    assert.ok(run.log.indexOf(AWARDS) < run.log.indexOf(CHECKBOOK), "awards are materialized before Checkbook reads them");
    assert.ok(run.log.indexOf(CHECKBOOK) < run.log.indexOf(REGISTERED), "registered contracts are built from this run's Checkbook pull");
    assert.equal(run.log.filter((command) => command === LINKS).length, 1);
    assert.equal(run.log.filter((command) => command === MODEL).length, 1);
    assert.ok(run.receipt.commands.every((row) => row.status === "succeeded" && row.kind !== "pinned-input"));

    // One new cohort: new spine, new model carrying the spine's vintage, new links from the same run.
    assert.notEqual(digestOf(tree, SPINE_SOURCE_PATH), before.spine);
    assert.notEqual(digestOf(tree, READ_MODEL_PATH), before.model);
    assert.notEqual(digestOf(tree, LINKS_PATH), before.links);
    const manifest = JSON.parse(bytesOf(tree, READ_MODEL_PATH));
    assert.equal(manifest.generated_at, RUNS[1]);
    assert.equal(JSON.parse(bytesOf(tree, LINKS_PATH)).generated_at, RUNS[1]);
    assert.equal(manifest.source_cohort.sources.find((source) => source.role === "spine").sha256, digestOf(tree, SPINE_SOURCE_PATH));
    assert.deepEqual(run.receipt.source_cohort, manifest.source_cohort);

    const { staged, promoted } = await stageAndPromote(s, tree, RUNS[1]);
    assert.notEqual(staged.group_id, groupA, "a new immutable group, not the active one again");
    assert.equal(promoted.status, "promoted");
    assert.equal(promoted.previous_group_id, groupA);

    const consumer = s.tree("consumer");
    const receipt = await hydrate(s, consumer, RUNS[1]);
    assert.equal(receipt.group_id, staged.group_id);
    assert.equal(readHydratedInput(consumer).group_id, staged.group_id);
    assert.deepEqual(bytesOf(consumer, READ_MODEL_PATH), bytesOf(tree, READ_MODEL_PATH));
    assert.deepEqual(bytesOf(consumer, LINKS_PATH), bytesOf(tree, LINKS_PATH));
    const coherent = keywordCoherence(consumer, receipt);
    assert.equal(coherent.ok, true, JSON.stringify(coherent.findings));
    assert.ok(coherent.served_count > 0);
    // The same check names the production failure when a group carries no sealed cohort.
    assert.ok(keywordCoherence(consumer, receipt, { withoutCohort: true }).findings
      .some((finding) => finding.code === "missing_source_provenance"));
    assert.equal(derivePinnedInputsFromHydratedGroup(consumer, { check: false }).ok, true);
  } finally { s.done(); }
});

test("a reused tree with a re-hydrated or a left-over receipt still produces a new group each run", async () => {
  const s = scratch();
  try {
    await seedActiveGroup(s);
    const tree = s.tree("warehouse");
    await hydrate(s, tree, RUNS[1]);
    assert.equal(produce(tree, RUNS[1], { serial: 3 }).status, 0);
    const groupB = (await stageAndPromote(s, tree, RUNS[1])).staged.group_id;

    // Next run, same tree: the earlier run's receipt and outputs are still
    // there, and hydration writes a fresh consumer receipt for the active group.
    assert.ok(existsSync(path.join(tree, PRODUCER_REBUILD_RECEIPT_PATH)));
    assert.equal((await hydrate(s, tree, RUNS[2])).group_id, groupB);
    const second = produce(tree, RUNS[2], { serial: 4 });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(second.receipt.consumer_handoff, { state: "hydrated", group_id: groupB, retired: true });
    assert.equal(second.receipt.generated_at, RUNS[2], "the receipt is this run's, not the one left in the tree");
    const groupC = (await stageAndPromote(s, tree, RUNS[2])).staged.group_id;
    assert.notEqual(groupC, groupB);

    // A run whose hydration did not replace the receipt: the ignored file from
    // the last run names a group the tree no longer holds. A consumer refuses it.
    const leftover = { schema: INPUT_RECEIPT_SCHEMA, status: "hydrated", group_id: groupB, input_digest: "0".repeat(64) };
    writeFileSync(path.join(tree, INPUT_RECEIPT_PATH), JSON.stringify(leftover));
    assert.throws(() => readHydratedInput(tree), /no longer match its digest/);
    assert.throws(() => derivePinnedInputsFromHydratedGroup(tree), /no longer match its digest/);
    const third = produce(tree, RUNS[3], { serial: 5 });
    assert.equal(third.status, 0, third.stderr);
    assert.deepEqual(third.receipt.consumer_handoff, { state: "stale", group_id: groupB, retired: true });
    const { staged, promoted } = await stageAndPromote(s, tree, RUNS[3]);
    assert.notEqual(staged.group_id, groupC);
    assert.equal(promoted.previous_group_id, groupC);

    const consumer = s.tree("consumer");
    const receipt = await hydrate(s, consumer, RUNS[3]);
    assert.equal(receipt.group_id, staged.group_id);
    assert.equal(JSON.parse(bytesOf(consumer, READ_MODEL_PATH)).generated_at, RUNS[3]);
    assert.equal(keywordCoherence(consumer, receipt).ok, true);
  } finally { s.done(); }
});

test("a producer run that does not yield one fresh cohort fails before staging and leaves nothing a consumer can trust", async () => {
  const s = scratch();
  try {
    const groupA = await seedActiveGroup(s);
    const cases = [
      { name: "checkbook-fails", env: { PRODUCER_FIXTURE_FAIL: CHECKBOOK }, finding: /checkbook_contracts\.mjs.* failed/ },
      { name: "checkbook-unchanged", env: { PRODUCER_FIXTURE_CHECKBOOK: "unchanged" }, finding: /not a population-backed Checkbook observation|observed nothing new/ },
      { name: "links-fail", env: { PRODUCER_FIXTURE_FAIL: LINKS }, finding: /build_money_award_links\.mjs.* failed/ },
      { name: "model-fails", env: { PRODUCER_FIXTURE_FAIL: MODEL }, finding: /build_shared_procurement_read_model\.mjs.* failed/ },
    ];
    for (const item of cases) {
      const tree = s.tree(item.name);
      await hydrate(s, tree, RUNS[1]);
      const run = produce(tree, RUNS[1], { serial: 3, env: item.env });
      assert.equal(run.status, 1, `${item.name}: the producer exits non-zero`);
      assert.equal(run.receipt.status, "failed", item.name);
      assert.ok(run.receipt.findings.some((finding) => item.finding.test(finding)), `${item.name}: ${JSON.stringify(run.receipt.findings)}`);
      assert.match(run.stderr, /procurement producer rebuild: /);
      // The tree is no longer proof of group A and was never a new group.
      assert.equal(inspectHydratedInput(tree).state, "absent", item.name);
      assert.throws(() => derivePinnedInputsFromHydratedGroup(tree), /require proof of the just-hydrated release group/);
    }
    // The pinned spine stood in for a new observation in none of them, and
    // the active group is the one promoted before these runs.
    const head = await hydrate(s, s.tree("consumer"), RUNS[1]);
    assert.equal(head.group_id, groupA);
  } finally { s.done(); }
});

test("an unchanged pinned spine blocks the model before staging", async () => {
  const s = scratch();
  try {
    await seedActiveGroup(s);
    const tree = s.tree("warehouse");
    await hydrate(s, tree, RUNS[3]);
    const hydratedModel = bytesOf(tree, READ_MODEL_PATH);
    const run = produce(tree, RUNS[3], { serial: 1, env: { PRODUCER_FIXTURE_CHECKBOOK: "unchanged" } });
    assert.equal(run.status, 1);
    assert.ok(run.receipt.findings.some((finding) =>
      /did not publish a population-backed procurement spine/.test(finding)));
    assert.deepEqual(bytesOf(tree, READ_MODEL_PATH), hydratedModel);
    // Other source files can advance independently. Staging still rejects a
    // retained model whose source seal no longer matches the tree.
    await assert.rejects(stageAndPromote(s, tree, RUNS[3]), /do not match the sealed source cohort; refusing to stage/);
  } finally { s.done(); }
});

test("retiring a consumer receipt reports what it replaced and never invents one", () => {
  const s = scratch();
  try {
    const tree = s.tree("warehouse");
    assert.deepEqual(retireHydratedInputForProducer(tree), { state: "absent", group_id: null, retired: false });
    mkdirSync(path.join(tree, ".artifacts"), { recursive: true });
    const file = path.join(tree, INPUT_RECEIPT_PATH);
    writeFileSync(file, JSON.stringify({ schema: INPUT_RECEIPT_SCHEMA, status: "data_condition" }));
    assert.deepEqual(retireHydratedInputForProducer(tree), { state: "not_hydrated", group_id: null, retired: true });
    writeFileSync(file, "{");
    assert.deepEqual(retireHydratedInputForProducer(tree), { state: "invalid", group_id: null, retired: true });
    assert.equal(existsSync(file), false);
  } finally { s.done(); }
});

test("the orchestrated procurement cohort hydrates as a consumer and rebuilds through the producer entry point", () => {
  const assets = readFileSync(path.join(REPO, "ops/dagster/cityscroll_dagster/assets.py"), "utf8");
  const cohort = assets.slice(assets.indexOf("def cohort_procurement"), assets.indexOf("def cohort_contracts_awards"));
  assert.match(assets, /PROCUREMENT_REBUILD_TOOL = "tools\/rebuild_procurement_release_group\.mjs"/);
  assert.ok(existsSync(path.join(REPO, PRODUCER)));
  assert.match(assets, /"--include-procurement"/, "readers in the tree still get the active group");
  assert.ok(cohort.indexOf("PROCUREMENT_REBUILD_TOOL") > 0);
  assert.ok(cohort.indexOf("PROCUREMENT_REBUILD_TOOL") < cohort.indexOf('"--stage-group"'), "the rebuild precedes staging");
  assert.ok(cohort.indexOf('"--stage-group"') < cohort.indexOf('"--promote-group"'));
  // The members are built only inside the producer run, never as loose steps
  // that could run against a consumer receipt.
  assert.doesNotMatch(cohort, /build_money_award_links|build_shared_procurement_read_model/);
});
