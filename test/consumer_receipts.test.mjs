/**
 * The installed App stores two receipts for the data repository's retirement
 * evidence: its procurement hydration receipt and the warehouse verification
 * outcome. These checks pin their schemas, the installed markers the reader
 * requires, atomic writes, and that nothing is written without a configured
 * state directory, in CI, or from an outcome that did not complete. The
 * hydration receipt names the public procurement release the hydrated group
 * was delivered with, and its identity and input digest are checked against
 * an independent seal of that release. Every instant is fixed; no network is
 * contacted.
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
  PUBLIC_PROCUREMENT_HEAD_PATH,
  SPINE_PATH,
  WAREHOUSE_OUTCOME_FILE,
  WAREHOUSE_OUTCOME_SCHEMA,
  WAREHOUSE_RUNNER_FILES,
  appHydrationReceiptWanted,
  consumerReceiptsDir,
  publicProcurementObjectPath,
  resolvePublicProcurementHead,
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

// The registry entries the resolver maps hydrated members through: each v1
// member's source policy id is the dataset id the public release uses.
const GROUP_MEMBERS = [
  { dataset_id: "shared-procurement-read-model", source_policy_id: "contracts-procurement-rows" },
  { dataset_id: "money-award-links", source_policy_id: "contracts-award-links" },
];
const WIRE_MEMBERS = [
  { dataset_id: "money-award-links", release_id: "20261214T051500Z-111111111111", manifest_sha256: "1".repeat(64), observed_at: "2026-12-14T05:15:00.000Z", files: 1, bytes: 10 },
  { dataset_id: "shared-procurement-read-model", release_id: "20261214T051455Z-222222222222", manifest_sha256: "2".repeat(64), observed_at: "2026-12-14T05:14:55.000Z", files: 2, bytes: 20 },
];

// An independent seal of a public release, written from the reader's
// contract rather than imported from the App: identity over the members'
// dataset id, manifest digest and observation instant with the producer
// commit, and an input digest over the object inventory as objects/<sha256>.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function sealPublicRelease({ producer_commit, members, objects }) {
  const inputs = members.map(({ dataset_id, manifest_sha256, observed_at }) => ({ dataset_id, manifest_sha256, observed_at }))
    .sort((a, b) => a.dataset_id.localeCompare(b.dataset_id));
  const derivation_hash = sha(JSON.stringify({ group_name: "procurement", members: inputs, producer_commit, schema_major: 1 }));
  const newest = new Date(Math.max(...inputs.map((row) => Date.parse(row.observed_at)))).toISOString();
  const group_id = `${newest.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}-${derivation_hash.slice(0, 12)}`;
  const input_digest = sha(canonical(objects.map((row) => ({ path: `objects/${row.sha256}`, sha256: row.sha256, bytes: row.bytes }))
    .sort((a, b) => a.path.localeCompare(b.path))));
  return { group_id, derivation_hash, input_digest };
}

// A five-member public release delivered with `wireMembers`: the two
// hydrated members appear under their public ids with the same observation
// instants; three more members only the public release carries.
function publicRelease({ wireMembers = WIRE_MEMBERS, producer = "4".repeat(40), shift = {}, tamper = {} } = {}) {
  const observed = Object.fromEntries(wireMembers.map((m) => [GROUP_MEMBERS.find((g) => g.dataset_id === m.dataset_id).source_policy_id, m.observed_at]));
  const members = [
    { dataset_id: "contracts-award-links", observed_at: observed["contracts-award-links"], manifest_sha256: "a".repeat(64) },
    { dataset_id: "contracts-procurement-rows", observed_at: observed["contracts-procurement-rows"], manifest_sha256: "b".repeat(64) },
    { dataset_id: "contracts-procurement-query", observed_at: observed["contracts-procurement-rows"], manifest_sha256: "c".repeat(64) },
    { dataset_id: "open-notice-document-listings", observed_at: "2026-12-13T23:00:00.000Z", manifest_sha256: "d".repeat(64) },
    { dataset_id: "open-procurement-documents", observed_at: "2026-12-13T22:00:00.000Z", manifest_sha256: "e".repeat(64) },
  ].map((m) => {
    const at = shift[m.dataset_id] ?? m.observed_at;
    return { ...m, observed_at: at, release_id: `${at.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}-${m.manifest_sha256.slice(0, 12)}` };
  });
  const objects = [
    ...members.map((m, i) => ({ sha256: m.manifest_sha256, bytes: 200 + i })),
    { sha256: "f".repeat(64), bytes: 4096 },
    { sha256: "0".repeat(63) + "9", bytes: 8192 },
  ];
  const seal = sealPublicRelease({ producer_commit: producer, members, objects });
  const descriptor = {
    group_name: "procurement", group_id: seal.group_id, derivation_hash: seal.derivation_hash, schema_major: 1,
    producer_commit: producer, members, ...tamper.descriptor,
  };
  const descriptorBytes = Buffer.from(JSON.stringify(descriptor));
  const descriptorSha = tamper.descriptorSha ?? sha(descriptorBytes);
  const head = {
    schema: "cityscroll.release_group_head.v1", namespace: "staging", group_name: "procurement", group_id: seal.group_id,
    version: 7, generation: 7, epoch: 9, writer: "fixture", producer_commit: producer, descriptor_sha256: descriptorSha,
    members: Object.fromEntries(members.map((m) => [m.dataset_id, m.release_id])),
    observed_at: Object.fromEntries(members.map((m) => [m.dataset_id, m.observed_at])),
    objects: [...objects, { sha256: sha(descriptorBytes), bytes: descriptorBytes.length }],
    ...tamper.head,
  };
  return { head, descriptorBytes, seal: sealPublicRelease({ producer_commit: producer, members, objects: head.objects }) };
}

// A transport answering the public routes from a table, counting requests.
function publicTransport({ head, descriptorBytes }) {
  const seen = [];
  const transport = async (requestPath) => {
    seen.push(requestPath);
    if (requestPath === PUBLIC_PROCUREMENT_HEAD_PATH) return new Response(JSON.stringify(head));
    if (requestPath === publicProcurementObjectPath(head.descriptor_sha256)) return new Response(descriptorBytes);
    return new Response("not found", { status: 404 });
  };
  return { transport, seen };
}

async function resolvedPublicHead(options = {}) {
  const release = publicRelease(options);
  const { transport } = publicTransport(release);
  return resolvePublicProcurementHead({ transport, receipt: hydratedReceipt({ members: WIRE_MEMBERS }), members: GROUP_MEMBERS });
}

test("the receipts directory comes only from an explicit path or the installed state directory", () => {
  assert.equal(consumerReceiptsDir({ env: {} }), null);
  assert.equal(consumerReceiptsDir({ env: { CITYSCROLL_DATA_STATE_DIR: "  " } }), null);
  assert.equal(consumerReceiptsDir({ env: INSTALLED_ENV("/srv/state") }), path.resolve("/srv/state/consumer-receipts"));
  assert.equal(consumerReceiptsDir({ env: { ...INSTALLED_ENV("/srv/state"), CITYSCROLL_CONSUMER_RECEIPTS_DIR: "/srv/r" } }), path.resolve("/srv/r"));
  assert.equal(consumerReceiptsDir({ env: INSTALLED_ENV("/srv/state"), explicitDir: "/x/y" }), path.resolve("/x/y"));
});

test("a completed hydration is stored atomically as an installed App hydration receipt naming the public release", async () => {
  const s = scratch();
  try {
    const state = path.join(s.dir, "state");
    const publicHead = await resolvedPublicHead();
    const wire = hydratedReceipt({ members: WIRE_MEMBERS });
    const stored = storeAppHydrationReceipt(wire, { env: INSTALLED_ENV(state), now: () => Date.parse(OBSERVED), publicHead });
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
    // The reader's contract fields are the public release's, not the wire group's.
    const { seal } = publicRelease();
    assert.equal(doc.group_name, "procurement");
    assert.equal(doc.schema_major, 1);
    assert.equal(doc.group_id, seal.group_id);
    assert.equal(doc.derivation_hash, seal.derivation_hash);
    assert.equal(doc.producer_commit, "4".repeat(40));
    assert.equal(doc.input_digest, seal.input_digest);
    assert.notEqual(doc.group_id, wire.group_id);
    assert.equal(doc.members.length, 5);
    assert.equal(doc.public_release.head_path, PUBLIC_PROCUREMENT_HEAD_PATH);
    assert.equal(doc.public_release.descriptor_sha256, publicRelease().head.descriptor_sha256);
    assert.equal(doc.public_release.objects, publicRelease().head.objects.length);
    assert.deepEqual(doc.public_release.bound_members.map((row) => [row.dataset_id, row.public_dataset_id]), [
      ["money-award-links", "contracts-award-links"], ["shared-procurement-read-model", "contracts-procurement-rows"],
    ]);
    // The group the App read its bytes from stays as a diagnostic.
    for (const key of ["group_id", "derivation_hash", "producer_commit", "input_digest", "schema_major"]) {
      assert.equal(doc.wire_group[key], wire[key], `wire_group.${key}`);
    }
    assert.deepEqual(doc.wire_group.members, WIRE_MEMBERS);
    for (const flag of ["fixture", "synthetic", "merge", "skipped", "dry_run"]) assert.equal(doc[flag], undefined);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(listTree(path.join(state, "consumer-receipts")), [APP_HYDRATION_RECEIPT_FILE], "no temporary file is left");
  } finally { s.done(); }
});

test("nothing is stored without a state directory, in CI, from an incomplete hydration, or without the public release", async () => {
  const s = scratch();
  try {
    const state = path.join(s.dir, "state");
    const publicHead = await resolvedPublicHead();
    assert.equal(appHydrationReceiptWanted({ env: {} }), false);
    assert.equal(appHydrationReceiptWanted({ env: INSTALLED_ENV(state) }), true);
    assert.equal(appHydrationReceiptWanted({ env: { ...INSTALLED_ENV(state), CI: "true" } }), false);
    assert.equal(storeAppHydrationReceipt(hydratedReceipt(), { env: {}, publicHead }), null);
    assert.equal(storeAppHydrationReceipt(hydratedReceipt(), { env: { ...INSTALLED_ENV(state), CI: "true" }, publicHead }), null);
    assert.equal(storeAppHydrationReceipt(hydratedReceipt(), { env: { ...INSTALLED_ENV(state), GITHUB_ACTIONS: "true" }, publicHead }), null);
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt({ status: "data_condition" }), { env: INSTALLED_ENV(state), publicHead }), /did not complete/);
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt({ fixture: true }), { env: INSTALLED_ENV(state), publicHead }), /flagged fixture/);
    assert.throws(() => storeAppHydrationReceipt({ schema: "other" }, { env: INSTALLED_ENV(state), publicHead }), /not a/);
    // The wire group alone is never stored where the reader expects the public release.
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt(), { env: INSTALLED_ENV(state) }), /public procurement release/);
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt(), { env: INSTALLED_ENV(state), publicHead: { ...publicHead, input_digest: "x" } }), /not fully identified/);
    assert.throws(() => storeAppHydrationReceipt(hydratedReceipt(), { env: INSTALLED_ENV(state), publicHead: { ...publicHead, bound_members: [] } }), /not bound/);
    assert.deepEqual(listTree(state), []);
  } finally { s.done(); }
});

test("the public release is resolved from its head and descriptor and sealed over its object inventory", async () => {
  const release = publicRelease();
  const { transport, seen } = publicTransport(release);
  const resolved = await resolvePublicProcurementHead({ transport, receipt: hydratedReceipt({ members: WIRE_MEMBERS }), members: GROUP_MEMBERS });
  assert.equal(resolved.group_id, release.seal.group_id);
  assert.equal(resolved.derivation_hash, release.seal.derivation_hash);
  assert.equal(resolved.input_digest, release.seal.input_digest);
  assert.equal(resolved.producer_commit, "4".repeat(40));
  assert.equal(resolved.descriptor_sha256, release.head.descriptor_sha256);
  assert.equal(resolved.objects, release.head.objects.length);
  assert.equal(resolved.generation, 7);
  assert.equal(resolved.epoch, 9);
  assert.deepEqual(resolved.members.map((m) => m.dataset_id), [
    "contracts-award-links", "contracts-procurement-query", "contracts-procurement-rows", "open-notice-document-listings", "open-procurement-documents",
  ]);
  // One head read and one descriptor read, nothing else.
  assert.deepEqual(seen, [PUBLIC_PROCUREMENT_HEAD_PATH, publicProcurementObjectPath(release.head.descriptor_sha256)]);
  assert.equal(resolved.requests, 2);
});

test("a public release that is not the hydrated handover, or that disagrees with itself, is refused", async () => {
  const receipt = hydratedReceipt({ members: WIRE_MEMBERS });
  const refuse = async (release, pattern, { members = GROUP_MEMBERS, wire = receipt } = {}) => {
    const { transport } = publicTransport(release);
    await assert.rejects(resolvePublicProcurementHead({ transport, receipt: wire, members }), pattern);
  };
  // The head moved on to a later handover: the hydrated members' instants differ.
  await refuse(publicRelease({ shift: { "contracts-award-links": "2026-12-14T11:15:00.000Z" } }), /not the same handover/);
  await refuse(publicRelease({ shift: { "contracts-procurement-rows": "2026-12-14T05:14:55.001Z" } }), /not the same handover/);
  // The descriptor does not hash to the digest the head names.
  await refuse(publicRelease({ tamper: { descriptorSha: "9".repeat(64) } }), /does not match its digest/);
  // The descriptor claims a group its members do not derive.
  await refuse(publicRelease({ tamper: { descriptor: { derivation_hash: "8".repeat(64) } } }), /different groups/);
  await refuse(publicRelease({ tamper: { head: { group_id: "20261214T051500Z-000000000000" } } }), /different groups/);
  // Head and descriptor disagree about producer or membership.
  await refuse(publicRelease({ tamper: { head: { producer_commit: "5".repeat(40) } } }), /different producer commits/);
  await refuse(publicRelease({ tamper: { head: { members: { "contracts-award-links": "x" } } } }), /exactly the head's members/);
  // No inventory to seal, or an inventory row that is not a real object.
  await refuse(publicRelease({ tamper: { head: { objects: [] } } }), /no object inventory/);
  await refuse(publicRelease({ tamper: { head: { objects: [{ sha256: "f".repeat(64), bytes: 0 }] } } }), /invalid object/);
  // A hydrated member the registry cannot map, or that the release does not carry.
  await refuse(publicRelease(), /names no public dataset/, { members: GROUP_MEMBERS.slice(0, 1) });
  await refuse(publicRelease(), /has no contracts-elsewhere member/, {
    members: [GROUP_MEMBERS[0], { dataset_id: "money-award-links", source_policy_id: "contracts-elsewhere" }],
  });
  // Only a completed hydration is bound, and an unreadable head is an error, not a guess.
  await refuse(publicRelease(), /completed hydration/, { wire: hydratedReceipt({ status: "data_condition" }) });
  await assert.rejects(resolvePublicProcurementHead({
    transport: async () => new Response("no", { status: 404 }), receipt, members: GROUP_MEMBERS,
  }), /answered 404/);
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
    const libraryReceipt = await hydrateProcurementRelease({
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

    // The same handover's public release, published beside the staged group.
    const publish = (release) => {
      mkdirSync(path.join(storeDir, "staging/heads"), { recursive: true });
      mkdirSync(path.join(storeDir, "staging/objects"), { recursive: true });
      writeFileSync(path.join(storeDir, "staging/heads/procurement.json"), JSON.stringify(release.head));
      writeFileSync(path.join(storeDir, "staging/objects", release.head.descriptor_sha256), release.descriptorBytes);
    };

    // With no public release yet, hydration completes but nothing is stored.
    const state = path.join(s.dir, "state");
    const unpublished = run("unpublished", INSTALLED_ENV(state));
    assert.equal(unpublished.status, 4, unpublished.stderr);
    assert.match(unpublished.stderr, /hydrated, but no installed App hydration receipt was stored: the public procurement head answered 404/);
    assert.deepEqual(listTree(state), []);

    // A head that moved on to a later handover is refused the same way.
    const moved = publicRelease({ wireMembers: libraryReceipt.members, shift: { "contracts-award-links": "2026-12-14T11:00:00.000Z" } });
    publish(moved);
    const stale = run("stale", INSTALLED_ENV(state));
    assert.equal(stale.status, 4, stale.stderr);
    assert.match(stale.stderr, /not the same handover/);
    assert.deepEqual(listTree(state), []);

    const release = publicRelease({ wireMembers: libraryReceipt.members });
    publish(release);
    const installed = run("installed", INSTALLED_ENV(state));
    assert.equal(installed.status, 0, installed.stderr);
    const doc = JSON.parse(readFileSync(path.join(state, "consumer-receipts", APP_HYDRATION_RECEIPT_FILE), "utf8"));
    assert.equal(doc.schema, INPUT_RECEIPT_SCHEMA);
    assert.equal(doc.status, "hydrated");
    // The reader seals the public release; the receipt names it and keeps the
    // hydrated wire group as a diagnostic.
    assert.equal(doc.group_id, release.seal.group_id);
    assert.equal(doc.derivation_hash, release.seal.derivation_hash);
    assert.equal(doc.input_digest, release.seal.input_digest);
    assert.equal(doc.producer_commit, release.head.producer_commit);
    assert.equal(doc.wire_group.group_id, staged.group_id);
    assert.equal(doc.wire_group.input_digest, libraryReceipt.input_digest);
    assert.match(installed.stdout, new RegExp(`for public procurement release ${release.seal.group_id}`));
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
