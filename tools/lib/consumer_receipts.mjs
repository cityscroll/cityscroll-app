/**
 * Receipts the installed App stores for the data repository's retirement
 * evidence to read. The data repository only reads them; it never writes or
 * fills one in. So each receipt here is written only from an outcome this
 * process actually completed, and only when the installed host names a state
 * directory (`CITYSCROLL_DATA_STATE_DIR`) or an explicit receipts directory.
 *
 *   <state dir>/consumer-receipts/app-hydration-receipt.json
 *     cityscroll.procurement_release_input_receipt.v1, from a completed
 *     procurement release hydration, naming the public procurement release
 *     the hydrated group was delivered with (see `resolvePublicProcurementHead`).
 *   <state dir>/consumer-receipts/warehouse-verification-outcome.json
 *     cityscroll.warehouse_verification_outcome.v1, from a warehouse rebuild
 *     whose combined tree passed every verification family.
 *
 * The reader requires `source: "installed"`, `installed: true`, no fixture,
 * synthetic, merge, skipped or dry-run flag, and an `observed_at` instant after
 * its latest handover. A CI run is never an installed consumer, so nothing is
 * written there even when a directory is configured.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { PUBLIC_GROUP_ID_RE, groupDerivationText, groupIdFor } from "../../worker/src/lib/data_plane_manifest.mjs";
import { SPINE_SOURCE_PATH } from "./procurement_index_coherence.mjs";
import { INPUT_RECEIPT_SCHEMA, GROUP_NAME, inputDigest } from "./procurement_release_input.mjs";

export const CONSUMER_RECEIPTS_DIRNAME = "consumer-receipts";
export const APP_HYDRATION_RECEIPT_FILE = "app-hydration-receipt.json";
export const WAREHOUSE_OUTCOME_FILE = "warehouse-verification-outcome.json";
export const WAREHOUSE_OUTCOME_SCHEMA = "cityscroll.warehouse_verification_outcome.v1";
export const APP_HYDRATION_WRITER = "cityscroll-app-hydration";
export const WAREHOUSE_VERIFICATION_WRITER = "cityscroll-app-warehouse-verification";

// The spine and the Checkbook receipt the warehouse rebuild verifies.
export const SPINE_PATH = SPINE_SOURCE_PATH;
export const CHECKBOOK_RECEIPT_PATH = "warehouse/receipts/proof/checkbook_contracts_population_latest.json";
// The runner files an installed warehouse refresh executes. Their bytes must
// equal the default branch's for the outcome to say the runners match main.
export const WAREHOUSE_RUNNER_FILES = Object.freeze([
  "ops/first-class-refresh/bootstrap-warehouse-refresh.sh",
  "ops/first-class-refresh/preflight.sh",
  "ops/first-class-refresh/rebuild-committed-read-models.mjs",
  "ops/first-class-refresh/run-warehouse-refresh.sh",
]);

// The public procurement release: one head naming every member of the
// handover, and its content-addressed descriptor and objects.
export const PUBLIC_PROCUREMENT_HEAD_PATH = `/data/releases/public/${GROUP_NAME}/head.json`;
export const publicProcurementObjectPath = (sha256) => `/data/releases/public/${GROUP_NAME}/objects/${sha256}`;

const FLAGS = ["fixture", "synthetic", "merge", "skipped", "dry_run"];
const DIGEST = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;

const truthy = (value) => value != null && value !== "" && value !== "0" && value !== "false";

/** True when this process runs in CI, which is never an installed consumer. */
export function runningInCi(env = process.env) {
  return truthy(env.CI) || truthy(env.GITHUB_ACTIONS);
}

/**
 * The consumer-receipts directory, or null when none is configured. An
 * explicit directory wins over `CITYSCROLL_CONSUMER_RECEIPTS_DIR`, which wins
 * over `<CITYSCROLL_DATA_STATE_DIR>/consumer-receipts`.
 */
export function consumerReceiptsDir({ env = process.env, explicitDir = null } = {}) {
  const explicit = String(explicitDir || env.CITYSCROLL_CONSUMER_RECEIPTS_DIR || "").trim();
  if (explicit) return path.resolve(explicit);
  const stateDir = String(env.CITYSCROLL_DATA_STATE_DIR || "").trim();
  return stateDir ? path.resolve(stateDir, CONSUMER_RECEIPTS_DIRNAME) : null;
}

/**
 * Write `doc` to `file` atomically: a temporary file in the same directory,
 * flushed, then renamed into place with mode 0600. A reader sees the old file
 * or the new one, never a partial write.
 */
export function writeJsonAtomic(file, doc) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`);
  let fd = null;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, file);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  return createHash("sha256").update(bytes).digest("hex");
}

function observedInstant(now) {
  const instant = new Date(typeof now === "function" ? now() : now ?? Date.now());
  if (!Number.isFinite(instant.getTime())) throw new Error("consumer receipt needs a valid observation instant");
  return instant.toISOString();
}

function refuseFlags(doc, label) {
  const flagged = FLAGS.filter((flag) => doc?.[flag]);
  if (flagged.length) throw new Error(`refusing to store a ${label} flagged ${flagged.join(", ")}`);
}

function isoInstant(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

async function readPublic(transport, requestPath, what, { immutable }) {
  const response = await transport(requestPath, { immutable });
  if (!response?.ok) throw new Error(`${what} answered ${response?.status ?? "no status"}`);
  return new Uint8Array(await response.arrayBuffer());
}

function parseJsonBytes(bytes, what) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error(`${what} is not JSON`);
  }
}

/**
 * The public procurement release a completed hydration was delivered with.
 *
 * One procurement handover publishes the two-member group the App hydrates
 * and the public release that names every member of the handover. The data
 * repository seals the public release, so the installed receipt has to name
 * it. This reads the public head once, reads the descriptor it names and
 * checks its digest, re-derives the group id and derivation hash from the
 * descriptor's members, and binds it to the hydration: every hydrated member
 * must appear in the public release, under the dataset id its registry entry
 * names as its source policy, with the same observation instant. Anything
 * else (a head that moved to a later handover, an older pinned group, a
 * descriptor that disagrees with its head) throws, so the receipt never names
 * a release the App did not take part in.
 *
 * The input digest is taken over the head's object inventory, each object as
 * `objects/<sha256>` with its digest and length, sorted by path: the inventory
 * the data repository seals. Nothing is computed from a guess; every value is
 * read from the public routes or derived from what they served.
 */
export async function resolvePublicProcurementHead({ transport, receipt, members }) {
  if (typeof transport !== "function") throw new Error("a transport is required");
  if (receipt?.schema !== INPUT_RECEIPT_SCHEMA || receipt.status !== "hydrated") {
    throw new Error("the public head is bound only to a completed hydration");
  }
  const counter = { requests: 0 };
  const read = (requestPath, what, options) => {
    counter.requests += 1;
    return readPublic(transport, requestPath, what, options);
  };
  const head = parseJsonBytes(await read(PUBLIC_PROCUREMENT_HEAD_PATH, "the public procurement head", { immutable: false }), "the public procurement head");
  if (head?.group_name !== GROUP_NAME) throw new Error("the public head is not a procurement release");
  if (!PUBLIC_GROUP_ID_RE.test(String(head.group_id || ""))) throw new Error("the public head names no group id");
  if (!COMMIT.test(head.producer_commit || "")) throw new Error("the public head names no producer commit");
  if (!DIGEST.test(head.descriptor_sha256 || "")) throw new Error("the public head names no descriptor digest");
  if (!Array.isArray(head.objects) || head.objects.length === 0) throw new Error("the public head lists no object inventory");
  if (!head.members || typeof head.members !== "object" || Array.isArray(head.members)) throw new Error("the public head lists no members");

  const descriptorBytes = await read(publicProcurementObjectPath(head.descriptor_sha256), "the public procurement descriptor", { immutable: true });
  const descriptorSha = createHash("sha256").update(descriptorBytes).digest("hex");
  if (descriptorSha !== head.descriptor_sha256) throw new Error("the public descriptor does not match its digest");
  const descriptor = parseJsonBytes(descriptorBytes, "the public procurement descriptor");
  if (descriptor?.group_name !== GROUP_NAME || descriptor.schema_major !== 1) throw new Error("the public descriptor is not a procurement schema major 1 release");
  if (descriptor.producer_commit !== head.producer_commit) throw new Error("the public descriptor and head name different producer commits");
  if (!Array.isArray(descriptor.members) || descriptor.members.length < 2) throw new Error("the public descriptor lists no members");
  const publicMembers = descriptor.members.map((member) => {
    if (typeof member?.dataset_id !== "string" || !member.dataset_id.trim() || !isoInstant(member.observed_at) ||
      !DIGEST.test(member.manifest_sha256 || "") || typeof member.release_id !== "string" || !member.release_id.trim()) {
      throw new Error("the public descriptor lists an invalid member");
    }
    return { dataset_id: member.dataset_id, observed_at: member.observed_at, manifest_sha256: member.manifest_sha256, release_id: member.release_id };
  });
  const publicIds = publicMembers.map((member) => member.dataset_id);
  if (new Set(publicIds).size !== publicIds.length) throw new Error("the public descriptor lists a member twice");
  const headIds = Object.keys(head.members).sort();
  if (JSON.stringify([...publicIds].sort()) !== JSON.stringify(headIds) ||
    publicMembers.some((member) => head.members[member.dataset_id] !== member.release_id)) {
    throw new Error("the public descriptor does not hold exactly the head's members");
  }
  const derivationHash = createHash("sha256").update(groupDerivationText({
    groupName: GROUP_NAME, schemaMajor: 1, producerCommit: descriptor.producer_commit, members: publicMembers,
  })).digest("hex");
  const groupId = groupIdFor({ derivationHash, members: publicMembers });
  if (descriptor.derivation_hash !== derivationHash || descriptor.group_id !== groupId || head.group_id !== groupId) {
    throw new Error("the public head, its descriptor and its members name different groups");
  }

  // Bind the hydrated group to this release.
  if (!Array.isArray(receipt.members) || receipt.members.length === 0) throw new Error("the hydration receipt lists no members");
  const publicIdFor = new Map((members || []).map((member) => [member.dataset_id, member.source_policy_id]));
  const bound = receipt.members.map((member) => {
    const publicId = publicIdFor.get(member.dataset_id);
    if (!publicId) throw new Error(`the registry names no public dataset for ${member.dataset_id}`);
    const match = publicMembers.find((row) => row.dataset_id === publicId);
    if (!match) throw new Error(`the public release ${groupId} has no ${publicId} member for ${member.dataset_id}`);
    if (!isoInstant(member.observed_at) || match.observed_at !== member.observed_at) {
      throw new Error(`hydrated ${member.dataset_id} was observed at ${member.observed_at}, the public release ${groupId} names ${publicId} observed at ${match.observed_at}: not the same handover`);
    }
    return { dataset_id: member.dataset_id, public_dataset_id: publicId, observed_at: member.observed_at };
  });

  const objects = head.objects.map((row) => {
    if (!DIGEST.test(row?.sha256 || "") || !Number.isSafeInteger(row.bytes) || row.bytes <= 0) {
      throw new Error("the public head lists an invalid object");
    }
    return { path: `objects/${row.sha256}`, sha256: row.sha256, bytes: row.bytes };
  });
  if (new Set(objects.map((row) => row.path)).size !== objects.length) throw new Error("the public head lists an object twice");

  return {
    group_id: groupId,
    derivation_hash: derivationHash,
    producer_commit: descriptor.producer_commit,
    schema_major: 1,
    descriptor_sha256: descriptorSha,
    input_digest: inputDigest(objects),
    objects: objects.length,
    generation: Number.isInteger(head.generation) ? head.generation : null,
    epoch: Number.isInteger(head.epoch) ? head.epoch : null,
    members: publicMembers.sort((a, b) => a.dataset_id.localeCompare(b.dataset_id)),
    bound_members: bound,
    requests: counter.requests,
  };
}

function checkPublicHead(publicHead) {
  if (!publicHead) throw new Error("the installed receipt names the public procurement release; resolve it with resolvePublicProcurementHead first");
  if (!PUBLIC_GROUP_ID_RE.test(String(publicHead.group_id || "")) || !COMMIT.test(publicHead.producer_commit || "") ||
    !DIGEST.test(publicHead.derivation_hash || "") || !DIGEST.test(publicHead.input_digest || "") ||
    !DIGEST.test(publicHead.descriptor_sha256 || "") || publicHead.schema_major !== 1) {
    throw new Error("the public procurement release is not fully identified");
  }
  if (!Array.isArray(publicHead.bound_members) || publicHead.bound_members.length === 0) {
    throw new Error("the public procurement release is not bound to the hydration");
  }
}

/**
 * The installed App hydration receipt built from a completed hydration
 * receipt and the public procurement release it was bound to. Only a
 * `hydrated` procurement receipt qualifies; a data condition or any other
 * status is not a completed hydration. The hydration's own source description
 * moves to `hydration_source` so `source` can name the installed consumer.
 *
 * The top-level identity (`group_id`, `derivation_hash`, `producer_commit`,
 * `input_digest`, `members`) is the public release's, which is what the data
 * repository seals and compares. The two-member group the App read its bytes
 * from stays under `wire_group` as a diagnostic, with its own digest over the
 * site paths it hydrated.
 */
export function appHydrationConsumerReceipt(receipt, { now, publicHead } = {}) {
  if (receipt?.schema !== INPUT_RECEIPT_SCHEMA) throw new Error(`not a ${INPUT_RECEIPT_SCHEMA} receipt`);
  if (receipt.status !== "hydrated") throw new Error(`hydration did not complete (status ${receipt.status ?? "missing"})`);
  if (receipt.group_name !== GROUP_NAME) throw new Error(`not a ${GROUP_NAME} hydration receipt`);
  if (!receipt.group_id || !DIGEST.test(receipt.input_digest || "")) throw new Error("hydration receipt names no group or input digest");
  refuseFlags(receipt, "hydration receipt");
  checkPublicHead(publicHead);
  const {
    source: hydrationSource, group_id: wireGroupId, derivation_hash: wireDerivation, producer_commit: wireProducer,
    input_digest: wireDigest, members: wireMembers, schema_major: wireMajor, ...rest
  } = receipt;
  return {
    ...rest,
    group_id: publicHead.group_id,
    derivation_hash: publicHead.derivation_hash,
    schema_major: publicHead.schema_major,
    producer_commit: publicHead.producer_commit,
    input_digest: publicHead.input_digest,
    members: publicHead.members,
    public_release: {
      head_path: PUBLIC_PROCUREMENT_HEAD_PATH,
      descriptor_sha256: publicHead.descriptor_sha256,
      generation: publicHead.generation ?? null,
      epoch: publicHead.epoch ?? null,
      objects: publicHead.objects ?? null,
      input_digest_basis: "the public head's object inventory, each object as objects/<sha256> with its digest and length, sorted by path",
      bound_members: publicHead.bound_members,
    },
    wire_group: {
      group_id: wireGroupId,
      derivation_hash: wireDerivation ?? null,
      schema_major: wireMajor ?? null,
      producer_commit: wireProducer ?? null,
      input_digest: wireDigest,
      input_digest_basis: "the hydrated files under site/data, by path relative to data/",
      members: wireMembers ?? [],
    },
    hydration_source: hydrationSource ?? null,
    source: "installed",
    installed: true,
    writer: APP_HYDRATION_WRITER,
    observed_at: observedInstant(now),
  };
}

/** Whether an installed App hydration receipt would be stored in this environment. */
export function appHydrationReceiptWanted({ env = process.env, explicitDir = null } = {}) {
  return Boolean(consumerReceiptsDir({ env, explicitDir })) && !runningInCi(env);
}

/**
 * Store the installed App hydration receipt when a receipts directory is
 * configured. `publicHead` is the result of `resolvePublicProcurementHead`
 * for this hydration. Returns `{ file, sha256 }`, or null when nothing was
 * written.
 */
export function storeAppHydrationReceipt(receipt, { env = process.env, explicitDir = null, now, publicHead } = {}) {
  if (!appHydrationReceiptWanted({ env, explicitDir })) return null;
  const dir = consumerReceiptsDir({ env, explicitDir });
  const doc = appHydrationConsumerReceipt(receipt, { now, publicHead });
  const file = path.join(dir, APP_HYDRATION_RECEIPT_FILE);
  return { file, sha256: writeJsonAtomic(file, doc) };
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Whether the runner files in `root` are byte-for-byte the default branch's.
 * Measured from Git blob ids: the working file against
 * `origin/<branch>:<path>`. An unresolvable ref or file counts as a mismatch.
 */
export function warehouseRunnersMatchMain(root, { branch = "main", files = WAREHOUSE_RUNNER_FILES, gitRun = git } = {}) {
  const mainRef = `origin/${branch}`;
  const runners = files.map((file) => {
    const installed = existsSync(path.join(root, file)) ? gitRun(root, ["hash-object", "--", file]) : null;
    const main = gitRun(root, ["rev-parse", "--verify", "--quiet", `${mainRef}:${file}`]);
    return { path: file, installed_blob: installed, main_blob: main, matches: Boolean(installed && main && installed === main) };
  });
  return { main_ref: mainRef, match: runners.every((row) => row.matches), runners };
}

/**
 * The measured warehouse digests of a verified tree: the spine's bytes, and
 * the Checkbook graph slice in the spine checked against its population
 * receipt. Throws when the spine or receipt is missing or they disagree, so a
 * disagreement is never stored as verified.
 */
export function measureWarehouseTree(root) {
  const spinePath = path.join(root, SPINE_PATH);
  if (!existsSync(spinePath)) throw new Error(`no spine at ${SPINE_PATH}`);
  const spineBytes = readFileSync(spinePath);
  const spine = JSON.parse(spineBytes);
  const receipt = JSON.parse(readFileSync(path.join(root, CHECKBOOK_RECEIPT_PATH), "utf8"));
  if (receipt?.status !== "complete" || receipt.failure_state != null) throw new Error("the Checkbook population receipt is not complete");
  const rows = spine?.rows?.checkbook_contracts;
  if (!Array.isArray(rows)) throw new Error("the spine carries no Checkbook rows");
  const sliceSha = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  if (rows.length !== receipt.graph_slice?.row_count) throw new Error("the spine's Checkbook row count does not match its receipt");
  if (sliceSha !== receipt.checksums?.committed_graph_slice_sha256) throw new Error("the spine's Checkbook slice does not match its receipt");
  return {
    spine_sha256: createHash("sha256").update(spineBytes).digest("hex"),
    graph_slice_sha256: sliceSha,
    checkbook_rows: rows.length,
  };
}

/**
 * The installed warehouse verification outcome for a tree the rebuild
 * verified. The caller passes `verified: true` only after every verification
 * family passed on the combined tree.
 */
export function warehouseVerificationOutcome({ root, verified, now, branch = "main", gitRun = git } = {}) {
  if (verified !== true) throw new Error("the warehouse tree was not verified");
  const measured = measureWarehouseTree(root);
  const runners = warehouseRunnersMatchMain(root, { branch, gitRun });
  return {
    schema: WAREHOUSE_OUTCOME_SCHEMA,
    status: "verified",
    source: "installed",
    installed: true,
    writer: WAREHOUSE_VERIFICATION_WRITER,
    observed_at: observedInstant(now),
    app_commit: gitRun(root, ["rev-parse", "HEAD"]),
    ...measured,
    installed_runners_match_main: runners.match,
    runners: { main_ref: runners.main_ref, files: runners.runners },
  };
}

/**
 * Store the installed warehouse verification outcome when a receipts
 * directory is configured. Returns `{ file, sha256 }`, or null when nothing
 * was written.
 */
export function storeWarehouseVerificationOutcome({ root, verified, env = process.env, explicitDir = null, now, branch, gitRun } = {}) {
  const dir = consumerReceiptsDir({ env, explicitDir });
  if (!dir || runningInCi(env)) return null;
  const doc = warehouseVerificationOutcome({
    root, verified, now, branch: branch || env.DEFAULT_BRANCH || "main", ...(gitRun ? { gitRun } : {}),
  });
  const file = path.join(dir, WAREHOUSE_OUTCOME_FILE);
  return { file, sha256: writeJsonAtomic(file, doc) };
}
