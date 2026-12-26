/**
 * The installed App stores two receipts for the data repository's retirement
 * evidence: its procurement hydration receipt and the warehouse verification
 * outcome. These checks pin their schemas, the installed markers the reader
 * requires, atomic writes, and that nothing is written without a configured
 * state directory, in CI, or from an outcome that did not complete. Every
 * instant is fixed; no network is contacted.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createStoreTransport, hydrateProcurementRelease } from "../tools/hydrate_procurement_release.mjs";
import {
  APP_HYDRATION_RECEIPT_FILE,
  CHECKBOOK_RECEIPT_PATH,
  SPINE_PATH,
  WAREHOUSE_OUTCOME_FILE,
  WAREHOUSE_OUTCOME_SCHEMA,
  WAREHOUSE_RUNNER_FILES,
  consumerReceiptsDir,
  storeAppHydrationReceipt,
  storeWarehouseVerificationOutcome,
  warehouseRunnersMatchMain,
} from "../tools/lib/consumer_receipts.mjs";
import { promoteReleaseGroup, stageReleaseGroup } from "../tools/lib/data_release_group.mjs";
import { INPUT_RECEIPT_SCHEMA, R2_REGISTRY_PATH, assertProcurementSourceCohort } from "../tools/lib/procurement_release_input.mjs";
import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import { PRODUCER, writeWarehouseTree } from "./helpers/procurement_producer_fixture.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AT = "2026-12-14T05:15:00.000Z";
const OBSERVED = "2026-12-14T06:00:00.000Z";
const INSTALLED_ENV = (stateDir) => ({ CITYSCROLL_DATA_STATE_DIR: stateDir });

function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-consumer-receipts-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function hydratedReceipt(overrides = {}) {
  return {
    schema: INPUT_RECEIPT_SCHEMA,
    status: "hydrated",
    group_name: "procurement",
    group_id: "20261214T051500Z-0123456789ab",
    derivation_hash: "d".repeat(64),
    schema_major: 1,
    producer_commit: "c".repeat(40),
    app_commit: "a".repeat(40),
    source: { kind: "store", pinned: false },
    input_digest: "e".repeat(64),
    members: [],
    network: { release_origin_requests: 3, publisher_acquisition_requests: 0 },
    ...overrides,
  };
}

function listTree(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

test("the receipts directory comes only from an explicit path or the installed state directory", () => {
  assert.equal(consumerReceiptsDir({ env: {} }), null);
  assert.equal(consumerReceiptsDir({ env: { CITYSCROLL_DATA_STATE_DIR: "  " } }), null);
  assert.equal(consumerReceiptsDir({ env: INSTALLED_ENV("/srv/state") }), path.resolve("/srv/state/consumer-receipts"));
  assert.equal(consumerReceiptsDir({ env: { ...INSTALLED_ENV("/srv/state"), CITYSCROLL_CONSUMER_RECEIPTS_DIR: "/srv/r" } }), path.resolve("/srv/r"));
  assert.equal(consumerReceiptsDir({ env: INSTALLED_ENV("/srv/state"), explicitDir: "/x/y" }), path.resolve("/x/y"));
});

test("a completed hydration is stored atomically as an installed App hydration receipt", () => {
  const s = scratch();
  try {
    const state = path.join(s.dir, "state");
    const stored = storeAppHydrationReceipt(hydratedReceipt(), { env: INSTALLED_ENV(state), now: () => Date.parse(OBSERVED) });
    const file = path.join(state, "consumer-receipts", APP_HYDRATION_RECEIPT_FILE);
    assert.equal(stored.file, file);
    const bytes = readFileSync(file);
    assert.equal(stored.sha256, createHash("sha256").update(bytes).digest("hex"));
    const doc = JSON.parse(bytes);
    assert.equal(doc.schema, "cityscroll.procurement_release_input_receipt.v1");
    assert.equal(doc.status, "hydrated");
    assert.equal(doc.source, "installed");
    assert.equal(doc.installed, true);
    assert.equal(doc.observed_at, OBSERVED);
    assert.deepEqual(doc.hydration_source, { kind: "store", pinned: false });
    for (const key of ["group_name", "group_id", "schema_major", "producer_commit", "input_digest", "derivation_hash"]) {
      assert.equal(doc[key], hydratedReceipt()[key], key);
    }
    for (const flag of ["fixture", "synthetic", "merge", "skipped", "dry_run"]) assert.equal(doc[flag], undefined);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(listTree(path.join(state, "consumer-receipts")), [APP_HYDRATION_RECEIPT_FILE], "no temporary file is left");
  } finally { s.done(); }
});

test("nothing is stored without a state directory, in CI, or from an incomplete hydration", () => {
  const s = scratch();
  try {
    const state = path.join(s.dir, "state");
    assert.equal(storeAppHydrationReceipt(hydratedReceipt(), { env: {} }), null);
    assert.equal(storeAppHydrationReceipt(hydratedReceipt(), { env: { ...INSTALLED_ENV(state), CI: "true" } }), null);
    assert.equal(storeAppHydrationReceipt(hydratedReceipt(), { env: { ...INSTALLED_ENV(state), GITHUB_ACTIONS: "true" } }), null);
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt({ status: "data_condition" }), { env: INSTALLED_ENV(state) }), /did not complete/);
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt({ fixture: true }), { env: INSTALLED_ENV(state) }), /flagged fixture/);
    assert.throws(() => storeAppHydrationReceipt({ schema: "other" }, { env: INSTALLED_ENV(state) }), /not a/);
    assert.deepEqual(listTree(state), []);
  } finally { s.done(); }
});

function warehouseTree(root, { rows = [{ id: 1 }, { id: 2 }, { id: 3 }], receiptRows = rows } = {}) {
  const spine = { sources: { checkbook_contracts: { population_backed: true } }, rows: { checkbook_contracts: rows } };
  mkdirSync(path.dirname(path.join(root, SPINE_PATH)), { recursive: true });
  writeFileSync(path.join(root, SPINE_PATH), `${JSON.stringify(spine)}\n`);
  mkdirSync(path.dirname(path.join(root, CHECKBOOK_RECEIPT_PATH)), { recursive: true });
  writeFileSync(path.join(root, CHECKBOOK_RECEIPT_PATH), JSON.stringify({
    schema: "cityscroll.checkbook_contracts_population_receipt.v1",
    status: "complete",
    failure_state: null,
    graph_slice: { row_count: receiptRows.length },
    checksums: { committed_graph_slice_sha256: createHash("sha256").update(JSON.stringify(receiptRows)).digest("hex") },
  }));
  return {
    spine: createHash("sha256").update(readFileSync(path.join(root, SPINE_PATH))).digest("hex"),
    slice: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
  };
}

// Git answered from a table: blob ids for the working files and for main.
function fakeGit({ installed, main }) {
  return (_root, args) => {
    if (args[0] === "hash-object") return installed[args.at(-1)] ?? null;
    if (args[0] === "rev-parse" && args[1] === "HEAD") return "f".repeat(40);
    if (args[0] === "rev-parse") return main[args.at(-1).replace(/^origin\/main:/, "")] ?? null;
    return null;
  };
}
const blobs = (tag) => Object.fromEntries(WAREHOUSE_RUNNER_FILES.map((file, i) => [file, `${tag}${i}`.padEnd(40, "0")]));

test("a verified warehouse tree is stored as an installed warehouse verification outcome", () => {
  const s = scratch();
  try {
    const root = path.join(s.dir, "tree");
    const { spine, slice } = warehouseTree(root);
    for (const file of WAREHOUSE_RUNNER_FILES) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), "x"); }
    const state = path.join(s.dir, "state");
    const stored = storeWarehouseVerificationOutcome({
      root, verified: true, env: INSTALLED_ENV(state), now: () => Date.parse(OBSERVED),
      gitRun: fakeGit({ installed: blobs("a"), main: blobs("a") }),
    });
    assert.equal(stored.file, path.join(state, "consumer-receipts", WAREHOUSE_OUTCOME_FILE));
    const doc = JSON.parse(readFileSync(stored.file, "utf8"));
    assert.equal(doc.schema, WAREHOUSE_OUTCOME_SCHEMA);
    assert.equal(doc.schema, "cityscroll.warehouse_verification_outcome.v1");
    assert.equal(doc.status, "verified");
    assert.equal(doc.source, "installed");
    assert.equal(doc.installed, true);
    assert.equal(doc.observed_at, OBSERVED);
    assert.equal(doc.spine_sha256, spine);
    assert.equal(doc.graph_slice_sha256, slice);
    assert.equal(doc.checkbook_rows, 3);
    assert.equal(doc.installed_runners_match_main, true);
    assert.equal(doc.app_commit, "f".repeat(40));
    assert.equal(statSync(stored.file).mode & 0o777, 0o600);
  } finally { s.done(); }
});

test("drifted runners are measured as not matching main", () => {
  const s = scratch();
  try {
    const root = path.join(s.dir, "tree");
    for (const file of WAREHOUSE_RUNNER_FILES) { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), "x"); }
    const main = blobs("a");
    const drifted = { ...main, [WAREHOUSE_RUNNER_FILES[2]]: "b".repeat(40) };
    const result = warehouseRunnersMatchMain(root, { gitRun: fakeGit({ installed: drifted, main }) });
    assert.equal(result.match, false);
    assert.deepEqual(result.runners.filter((row) => !row.matches).map((row) => row.path), [WAREHOUSE_RUNNER_FILES[2]]);
    // An unresolvable main is a mismatch, never a match.
    assert.equal(warehouseRunnersMatchMain(root, { gitRun: fakeGit({ installed: main, main: {} }) }).match, false);
  } finally { s.done(); }
});

test("an unverified or disagreeing warehouse tree, or one with no state directory, stores nothing", () => {
  const s = scratch();
  try {
    const state = path.join(s.dir, "state");
    const gitRun = fakeGit({ installed: blobs("a"), main: blobs("a") });
    const good = path.join(s.dir, "good");
    warehouseTree(good);
    assert.equal(storeWarehouseVerificationOutcome({ root: good, verified: true, env: {}, gitRun }), null);
    assert.equal(storeWarehouseVerificationOutcome({ root: good, verified: true, env: { ...INSTALLED_ENV(state), CI: "1" }, gitRun }), null);
    assert.throws(() => storeWarehouseVerificationOutcome({ root: good, verified: false, env: INSTALLED_ENV(state), gitRun }), /not verified/);
    const bad = path.join(s.dir, "bad");
    warehouseTree(bad, { receiptRows: [{ id: 1 }, { id: 2 }] });
    assert.throws(() => storeWarehouseVerificationOutcome({ root: bad, verified: true, env: INSTALLED_ENV(state), gitRun }), /row count/);
    assert.throws(() => storeWarehouseVerificationOutcome({ root: path.join(s.dir, "empty"), verified: true, env: INSTALLED_ENV(state), gitRun }), /no spine/);
    assert.deepEqual(listTree(state), []);
  } finally { s.done(); }
});

// The real hydration command, run against a group staged and promoted into a
// local store from the producer fixture tree.
test("the hydration command stores the installed receipt only when the state directory is set", async () => {
  const s = scratch();
  try {
    const registry = JSON.parse(readFileSync(path.join(REPO, R2_REGISTRY_PATH), "utf8"));
    const storeDir = path.join(s.dir, "store");
    const producer = writeWarehouseTree(path.join(s.dir, "producer"), { pinnedAt: "2026-12-10T22:24:26.058Z" });
    mkdirSync(path.join(producer, ".artifacts"), { recursive: true });
    const produced = spawnSync(process.execPath, [path.join(producer, PRODUCER), "--now", AT, "--receipt-out", ".artifacts/producer.json"], {
      cwd: producer, encoding: "utf8",
      env: { ...process.env, PRODUCER_FIXTURE_RUN_AT: AT, PRODUCER_FIXTURE_SERIAL: "2", PRODUCER_FIXTURE_LOG: path.join(producer, ".artifacts/log") },
    });
    assert.equal(produced.status, 0, produced.stderr);
    assertProcurementSourceCohort(producer);
    const store = createLocalObjectStore(storeDir);
    const staged = await stageReleaseGroup({
      store, rootDir: producer, registry, groupName: "procurement", producerCommit: "c".repeat(40), runId: "fixture",
      now: () => new Date(Date.parse(AT) + 60_000),
    });
    await promoteReleaseGroup({
      store, groupName: "procurement", groupId: staged.group_id, channel: "staging", lockDir: path.join(s.dir, "locks"),
      now: () => new Date(Date.parse(AT) + 120_000), appCommit: "c".repeat(40), writer: "fixture",
    });
    // The library call alone never stores a consumer receipt.
    const consumer = writeWarehouseTree(path.join(s.dir, "library"), { pinnedAt: "2026-12-10T22:24:26.058Z" });
    await hydrateProcurementRelease({
      sourceDir: consumer, groupId: "head", transport: createStoreTransport(storeDir, { channel: "staging" }),
      now: () => Date.parse(AT), appCommit: "c".repeat(40), sourceKind: "store",
    });

    const run = (name, extraEnv) => {
      const tree = writeWarehouseTree(path.join(s.dir, name), { pinnedAt: "2026-12-10T22:24:26.058Z" });
      const env = { ...process.env, ...extraEnv };
      delete env.CI; delete env.GITHUB_ACTIONS; delete env.CITYSCROLL_CONSUMER_RECEIPTS_DIR;
      if (!extraEnv.CITYSCROLL_DATA_STATE_DIR) delete env.CITYSCROLL_DATA_STATE_DIR;
      return spawnSync(process.execPath, [
        path.join(REPO, "tools/hydrate_procurement_release.mjs"), "--disposable-tree", "--source-dir", tree,
        "--store-dir", storeDir, "--channel", "staging", "--now", AT, "--app-commit", "c".repeat(40),
      ], { cwd: tree, encoding: "utf8", env });
    };

    const state = path.join(s.dir, "state");
    const installed = run("installed", INSTALLED_ENV(state));
    assert.equal(installed.status, 0, installed.stderr);
    const doc = JSON.parse(readFileSync(path.join(state, "consumer-receipts", APP_HYDRATION_RECEIPT_FILE), "utf8"));
    assert.equal(doc.schema, INPUT_RECEIPT_SCHEMA);
    assert.equal(doc.status, "hydrated");
    assert.equal(doc.group_id, staged.group_id);
    assert.equal(doc.source, "installed");
    assert.equal(doc.installed, true);
    assert.ok(Number.isFinite(Date.parse(doc.observed_at)) && new Date(doc.observed_at).toISOString() === doc.observed_at);
    assert.equal(doc.hydration_source.kind, "store");

    const plain = run("plain", {});
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stdout, /stored installed App hydration receipt/);
    assert.deepEqual(listTree(state), ["consumer-receipts", `consumer-receipts/${APP_HYDRATION_RECEIPT_FILE}`]);
  } finally { s.done(); }
});
