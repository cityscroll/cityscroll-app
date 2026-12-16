/**
 * Preparatory reader for a versioned public release manifest.
 *
 * Checkbook and Land each resolve one head per operation, then read only that
 * group's immutable member shards. A bad group falls back to the whole previous
 * group. The live Pages and Worker routes do not call this module, and it does
 * not publish, lock, or move a channel pointer.
 *
 * Identity reuses the worker derivation text and group id. The build-shaped
 * receipt records the app commit separately from the producer commit, so a new
 * generation can be read at the same app code SHA.
 *
 * Verify:
 *   node --test test/public_release_manifest.test.mjs
 *   node tools/audit-test-clocks.mjs
 *
 * Reversal: leave SEALED_GROUP_READS unset. Incumbent readers stay in place.
 * Revert this file and its test to remove the manifest check.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  PUBLIC_GROUP_ID_RE,
  canonicalJson,
  groupDerivationText,
  groupIdFor,
} from "../../worker/src/lib/data_plane_manifest.mjs";

export const PUBLIC_RELEASE_HEAD_SCHEMA = "cityscroll.public_release_head.v1";
export const PUBLIC_RELEASE_MANIFEST_SCHEMA = "cityscroll.public_release_manifest.v1";
export const SEALED_READ_SCHEMA = "cityscroll.sealed_release_read.v1";
export const SEALED_INPUT_RECEIPT_SCHEMA = "cityscroll.sealed_release_input_receipt.v1";
export const SEALED_DEPLOYMENT_SCHEMA = "cityscroll.sealed_release_deployment.v1";
export const SEALED_GROUP_READS_FLAG = "SEALED_GROUP_READS";
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_GROUP_BYTES = 512 * 1024 * 1024;
const MAX_SKEW_MS = 6 * 60 * 60 * 1000;
const MEMBER_SKEW_NOTE = "members of one operation must come from one run";

const PILOTS = {
  checkbook: {
    members: [
      {
        dataset_id: "checkbook-graph",
        path: "checkbook/graph.json",
        document_schema: "cityscroll.checkbook_graph_slice.v1",
        vintage_field: "generated_at",
        max_age_hours: 1080,
        policy_source: "checkbook-contracts.max_stale_days",
      },
      {
        dataset_id: "checkbook-receipt",
        path: "checkbook/receipt.json",
        document_schema: "cityscroll.checkbook_contracts_population_receipt.v1",
        vintage_field: "source.pulled_at",
        max_age_hours: 1080,
        policy_source: "checkbook-contracts.max_stale_days",
      },
    ],
  },
  land: {
    members: [
      {
        dataset_id: "land-project-catalog",
        path: "land/catalog.json",
        document_schema: "cityscroll.land_project_catalog.v1",
        vintage_field: "generated_at",
        max_age_hours: 168,
        policy_source: "land-default.hard_maximum_age_hours",
      },
      {
        dataset_id: "land-default",
        path: "land/defaults.json",
        schema_version: 1,
        vintage_field: "generated_at",
        max_age_hours: 168,
        policy_source: "land-default.hard_maximum_age_hours",
      },
      {
        dataset_id: "zap-projects-warehouse-lookup",
        path: "land/zap.json",
        vintage_field: "generated_at",
        max_age_hours: 168,
        policy_source: "zap-projects.hard_maximum_age_hours",
      },
    ],
  },
};

export const SEALED_PILOTS = Object.freeze({
  checkbook: Object.freeze({ members: Object.freeze(PILOTS.checkbook.members.map((member) => Object.freeze({ ...member }))) }),
  land: Object.freeze({ members: Object.freeze(PILOTS.land.members.map((member) => Object.freeze({ ...member }))) }),
});

const FALLBACK_CODES = new Set([
  "manifest_mismatch",
  "member_missing",
  "hash_mismatch",
  "stale_group",
  "incompatible_schema",
  "group_identity",
  "skewed_group",
  "document_invalid",
  "unreadable",
]);

export class SealedReleaseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SealedReleaseError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new SealedReleaseError(code, message);
};

export function sealedGroupReadsEnabled(env) {
  return env?.[SEALED_GROUP_READS_FLAG] === "true";
}

export function sealedReleaseDeployment({ appCommit, committedFlag = "false" } = {}) {
  if (!COMMIT_RE.test(String(appCommit || ""))) fail("app_pin", "app commit is not a commit");
  if (committedFlag !== "false") fail("live_switch", "sealed reads stay off in the committed configuration");
  return Object.freeze({
    schema: SEALED_DEPLOYMENT_SCHEMA,
    flag: SEALED_GROUP_READS_FLAG,
    committed_flag: committedFlag,
    enabled_on_routes: false,
    live_switch: false,
    route_defaults_changed: false,
    replaces_writers: false,
    app_commit: appCommit,
    pilots: Object.freeze(["checkbook", "land"]),
    reversal: "Leave SEALED_GROUP_READS unset. Incumbent readers keep serving. Revert the public release manifest reader to remove the check.",
  });
}

async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function inventoryDigest(shards) {
  const rows = shards.map((shard) => ({ bytes: shard.bytes, path: shard.path, sha256: shard.sha256 }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return sha256Hex(canonicalJson(rows));
}

export function releaseIdFor(observedAt, manifestSha) {
  const stamp = new Date(observedAt).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${manifestSha.slice(0, 12)}`;
}

export function createImmutableCache() {
  const stored = new Map();
  return {
    get(key) {
      return stored.get(key) || null;
    },
    set(key, value) {
      stored.set(key, value);
    },
    get size() {
      return stored.size;
    },
  };
}

function pilotOf(operation) {
  const pilot = PILOTS[operation];
  if (!pilot) fail("operation", "operation is not a sealed pilot");
  return pilot;
}

function headPath(operation) {
  return `/data/releases/public/${operation}/head.json`;
}

function manifestPath(operation, groupId) {
  return `/data/releases/public/${operation}/${groupId}/manifest.json`;
}

function shardPath(operation, groupId, memberPath) {
  return `/data/releases/public/${operation}/${groupId}/${memberPath}`;
}

function fieldAt(document, field) {
  return String(field || "").split(".").reduce((value, key) => value?.[key], document);
}

function decodeJson(bytes, what) {
  try {
    const document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!document || typeof document !== "object" || Array.isArray(document)) fail("document_invalid", `${what} is not a JSON object`);
    return document;
  } catch (error) {
    if (error instanceof SealedReleaseError) throw error;
    fail("document_invalid", `${what} is not JSON`);
  }
}

async function fetchBytes(transport, cache, requestPath, immutable) {
  if (immutable) {
    const hit = cache.get(requestPath);
    if (hit) return { ...hit, cache: "warm" };
  }
  const once = async () => {
    try {
      const response = await transport(requestPath, { immutable });
      const status = Number(response?.status);
      const declared = Number(response?.headers?.get?.("content-length") || "");
      if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) fail("hash_mismatch", "response is larger than a member shard");
      if (!response || typeof response.arrayBuffer !== "function") return { ok: false, status: status || 0, bytes: new Uint8Array() };
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_FILE_BYTES) fail("hash_mismatch", "response is larger than a member shard");
      return { ok: response.ok === true, status, bytes };
    } catch (error) {
      if (error instanceof SealedReleaseError) throw error;
      return { thrown: error };
    }
  };
  let attempt = await once();
  if (attempt.thrown || attempt.status === 429 || (Number.isInteger(attempt.status) && attempt.status >= 500)) {
    const again = await once();
    if (!again.thrown) attempt = again;
  }
  if (attempt.thrown || !attempt.ok) {
    const code = attempt.status === 404 ? "member_missing" : "unreadable";
    fail(code, `${requestPath} could not be read`);
  }
  const stored = { ok: true, status: attempt.status, bytes: attempt.bytes };
  if (immutable) cache.set(requestPath, stored);
  return { ...stored, cache: "cold" };
}

async function deriveIdentity(operation, producerCommit, members) {
  const text = groupDerivationText({
    groupName: operation,
    schemaMajor: 1,
    producerCommit,
    members,
  });
  const derivationHash = await sha256Hex(text);
  return {
    derivation_hash: derivationHash,
    group_id: groupIdFor({ derivationHash, members }),
  };
}

async function openGroup(transport, cache, operation, groupId, { now, historical, headBinding, counts }) {
  const pilot = pilotOf(operation);
  if (!PUBLIC_GROUP_ID_RE.test(groupId)) fail("group_identity", "group id is not a public group id");
  const manifestUrl = manifestPath(operation, groupId);
  if (headBinding && headBinding.manifest_path !== manifestUrl) fail("group_identity", "head names a different manifest");
  counts.manifests += 1;
  const loaded = await fetchBytes(transport, cache, manifestUrl, true);
  if (loaded.cache === "warm") counts.cache_hits += 1;
  const manifest = decodeJson(loaded.bytes, "public release manifest");
  if (manifest.schema !== PUBLIC_RELEASE_MANIFEST_SCHEMA
    || manifest.manifest_version !== 1
    || manifest.operation !== operation
    || manifest.schema_major !== 1
    || !COMMIT_RE.test(String(manifest.producer_commit || ""))
    || !Array.isArray(manifest.members)
    || manifest.members.length !== pilot.members.length) {
    fail("document_invalid", "invalid public release manifest");
  }
  const identity = await deriveIdentity(operation, manifest.producer_commit, manifest.members);
  if (manifest.group_id !== groupId || manifest.group_id !== identity.group_id
    || manifest.derivation_hash !== identity.derivation_hash
    || (headBinding && (headBinding.group_id !== identity.group_id || headBinding.derivation_hash !== identity.derivation_hash))) {
    fail("group_identity", "public release manifest does not match its head");
  }
  const observed = [];
  const documents = {};
  const bodies = {};
  const files = [];
  let declaredBytes = 0;
  for (const expected of pilot.members) {
    const member = manifest.members.find((item) => item.dataset_id === expected.dataset_id);
    if (!member) fail("member_missing", `${expected.dataset_id} is missing`);
    if (!Array.isArray(member.shards) || member.shards.length !== 1 || member.shards[0]?.path !== expected.path) {
      fail("member_missing", `${expected.dataset_id} does not list its shard`);
    }
    const shard = member.shards[0];
    if (!SHA256_RE.test(String(member.manifest_sha256 || "")) || !SHA256_RE.test(String(shard.sha256 || ""))
      || !Number.isSafeInteger(shard.bytes) || shard.bytes < 1 || shard.bytes > MAX_FILE_BYTES) {
      fail("manifest_mismatch", "invalid shard inventory");
    }
    if (await inventoryDigest(member.shards) !== member.manifest_sha256
      || member.release_id !== releaseIdFor(member.observed_at, member.manifest_sha256)) {
      fail("manifest_mismatch", "public manifest does not match the shard inventory");
    }
    const at = Date.parse(member.observed_at);
    if (!Number.isFinite(at) || new Date(member.observed_at).toISOString() !== member.observed_at) {
      fail("document_invalid", "invalid member vintage");
    }
    const ageHours = (now() - at) / 3_600_000;
    if (!historical && ageHours > expected.max_age_hours) fail("stale_group", `${expected.dataset_id} is past its policy limit`);
    observed.push(at);
    declaredBytes += shard.bytes;
    counts.shards += 1;
    const body = await fetchBytes(transport, cache, shardPath(operation, groupId, shard.path), true);
    if (body.cache === "warm") counts.cache_hits += 1;
    const actual = await sha256Hex(body.bytes);
    if (body.bytes.byteLength !== shard.bytes || actual !== shard.sha256) fail("hash_mismatch", `${shard.path} does not match the manifest`);
    const document = decodeJson(body.bytes, shard.path);
    if (expected.document_schema && document.schema !== expected.document_schema) fail("document_invalid", `${shard.path} schema mismatch`);
    if (expected.schema_version != null && document.schema_version !== expected.schema_version) fail("document_invalid", `${shard.path} schema mismatch`);
    if (fieldAt(document, expected.vintage_field) !== member.observed_at) fail("document_invalid", `${shard.path} vintage mismatch`);
    if (Array.isArray(document.rows) && Number.isSafeInteger(document.count) && document.count !== document.rows.length) {
      fail("document_invalid", `${shard.path} population mismatch`);
    }
    documents[expected.dataset_id] = document;
    bodies[expected.dataset_id] = body.bytes;
    files.push({ path: shard.path, sha256: shard.sha256, bytes: shard.bytes });
  }
  if (Math.max(...observed) - Math.min(...observed) > MAX_SKEW_MS) fail("skewed_group", MEMBER_SKEW_NOTE);
  if (declaredBytes > MAX_GROUP_BYTES) fail("hash_mismatch", "group exceeds the read budget");
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    groupId,
    manifest,
    documents,
    bodies,
    files,
    input_digest: await sha256Hex(canonicalJson(files)),
    historical: historical === true,
  };
}

async function resolveHead(transport, cache, operation) {
  let loaded;
  try {
    loaded = await fetchBytes(transport, cache, headPath(operation), false);
  } catch (error) {
    fail("no_eligible_group", `no eligible ${operation} group (${error?.message || error})`);
  }
  let head;
  try {
    head = decodeJson(loaded.bytes, "public release head");
  } catch (error) {
    fail("no_eligible_group", `no eligible ${operation} group (${error?.message || error})`);
  }
  if (head.schema !== PUBLIC_RELEASE_HEAD_SCHEMA || head.operation !== operation || head.schema_major !== 1
    || !PUBLIC_GROUP_ID_RE.test(String(head.group_id || ""))
    || head.manifest_path !== manifestPath(operation, head.group_id)) {
    fail("no_eligible_group", `no eligible ${operation} group (invalid head)`);
  }
  const ids = [head.group_id];
  if (head.previous_group_id != null && head.previous_group_id !== head.group_id) {
    if (!PUBLIC_GROUP_ID_RE.test(String(head.previous_group_id))) fail("no_eligible_group", `no eligible ${operation} group (invalid previous group)`);
    ids.push(head.previous_group_id);
  }
  return { head, ids };
}

/**
 * Read one pilot. The head is fetched once. Immutable manifest and shard
 * bodies may come from `cache`. `env.SEALED_GROUP_READS` must be "true";
 * otherwise the incumbent reader remains responsible and nothing is fetched.
 */
export async function readSealedRelease({
  operation,
  transport,
  now,
  appCommit,
  env = null,
  cache = createImmutableCache(),
  pinnedGroupId = null,
  historical = false,
} = {}) {
  if (typeof now !== "function") fail("clock", "readSealedRelease requires now()");
  if (!COMMIT_RE.test(String(appCommit || ""))) fail("app_pin", "app commit is not a commit");
  pilotOf(operation);
  if (!sealedGroupReadsEnabled(env)) {
    return {
      schema: SEALED_READ_SCHEMA,
      status: "incumbent",
      operation,
      app_commit: appCommit,
      fetched: false,
      rolled_back: false,
    };
  }
  const counts = { head: 0, manifests: 0, shards: 0, cache_hits: 0 };
  let ids;
  let head = null;
  if (pinnedGroupId) {
    if (!PUBLIC_GROUP_ID_RE.test(pinnedGroupId)) fail("group_identity", "pinned group id is not a public group id");
    ids = [pinnedGroupId];
  } else {
    counts.head = 1;
    const resolved = await resolveHead(transport, cache, operation);
    head = resolved.head;
    ids = resolved.ids;
  }
  const rejected = [];
  for (const [index, groupId] of ids.entries()) {
    try {
      const opened = await openGroup(transport, cache, operation, groupId, {
        now,
        historical: historical === true,
        headBinding: index === 0 ? head : null,
        counts,
      });
      return {
        schema: SEALED_READ_SCHEMA,
        status: "read",
        operation,
        app_commit: appCommit,
        producer_commit: opened.manifest.producer_commit,
        group_id: opened.groupId,
        previous_group_id: head?.previous_group_id ?? null,
        derivation_hash: opened.manifest.derivation_hash,
        input_digest: opened.input_digest,
        historical: opened.historical,
        rolled_back: index > 0,
        rejected,
        documents: opened.documents,
        bodies: opened.bodies,
        files: opened.files,
        reads: counts,
        fetched: true,
      };
    } catch (error) {
      if (!(error instanceof SealedReleaseError) || !FALLBACK_CODES.has(error.code)) throw error;
      rejected.push({ group_id: groupId, code: error.code });
    }
  }
  fail("no_eligible_group", `no eligible ${operation} group (${rejected.map((item) => item.code).join(", ")})`);
}

function receiptPath(sourceDir) {
  return path.join(sourceDir, ".artifacts", "sealed-release-input-receipt.json");
}

/**
 * Hydrate one pinned group into a disposable tree. The tree is unchanged until
 * every shard matches the manifest. This does not call a publisher.
 */
export async function hydrateSealedRelease({
  sourceDir,
  operation,
  groupId = "head",
  transport,
  now,
  appCommit,
  cache = createImmutableCache(),
  disposable = false,
  env = { SEALED_GROUP_READS: "true" },
} = {}) {
  if (disposable !== true) fail("disposable_tree", "hydration requires a disposable tree");
  const pinnedGroupId = groupId === "head" ? null : groupId;
  const read = await readSealedRelease({
    operation,
    transport,
    now,
    appCommit,
    env,
    cache,
    pinnedGroupId,
  });
  if (read.status !== "read") fail("incumbent", "sealed hydration is off");
  const root = path.join(sourceDir, "site", "data", "sealed", operation);
  rmSync(root, { recursive: true, force: true });
  for (const file of read.files) {
    const member = PILOTS[operation].members.find((item) => item.path === file.path);
    const destination = path.join(root, file.path);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, Buffer.from(read.bodies[member.dataset_id]));
  }
  const receipt = {
    schema: SEALED_INPUT_RECEIPT_SCHEMA,
    status: "hydrated",
    operation,
    group_id: read.group_id,
    producer_commit: read.producer_commit,
    derivation_hash: read.derivation_hash,
    app_commit: read.app_commit,
    input_digest: read.input_digest,
    historical: read.historical,
    rolled_back: read.rolled_back,
    files: read.files,
    reads: read.reads,
  };
  mkdirSync(path.dirname(receiptPath(sourceDir)), { recursive: true });
  writeFileSync(receiptPath(sourceDir), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

export function readSealedReceipt(sourceDir) {
  return JSON.parse(readFileSync(receiptPath(sourceDir), "utf8"));
}
