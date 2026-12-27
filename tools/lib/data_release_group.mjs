/**
 * Release groups for the R2 data plane: datasets whose published files must
 * be read from one coherent cohort (for example a read model and the link
 * table derived beside it in the same warehouse run).
 *
 * Staging and activation are separate steps:
 *
 *   stage    uploads content-addressed objects and immutable per-dataset
 *            release manifests, proves every byte by reading it back, and then
 *            writes one immutable group descriptor. It never reads or writes a
 *            channel pointer, so a staged cohort is inert and retryable.
 *   promote  under the exclusive channel-writer lock, applies every member's
 *            release to ONE new channel document in ONE write, reads the
 *            pointer back, and only then writes a promotion receipt.
 *   rollback does the same for a previously staged and verified group.
 *
 * Success is never recorded before the readback proves activation. Every
 * refusal leaves the active pointer untouched and records a failure receipt.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  GROUP_SCHEMA,
  canonicalJson,
  groupDerivationText,
  groupIdFor,
  RECEIPT_SCHEMA,
  RELEASE_SCHEMA,
  activeGroupOwning,
  applyReleaseToChannel,
  channelKeyFor,
  groupKeyFor,
  receiptKeyFor,
  releaseKeyFor,
  validateReleaseManifest,
} from "../../worker/src/lib/data_plane_manifest.mjs";
import {
  expandDatasetFiles,
  hashDatasetFiles,
  runWithConcurrency,
  sha256Hex,
} from "./data_release_files.mjs";
import { withWriterLock } from "./data_release_writer_lock.mjs";

const JSON_TYPE = { contentType: "application/json; charset=utf-8" };
const DEFAULT_CONCURRENCY = 4;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

export class GroupReleaseError extends Error {
  constructor(code, message, { receipt = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "GroupReleaseError";
    this.code = code;
    this.receipt = receipt;
  }
}

const jsonBytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
const stampOf = (date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** The hash that makes a group distinguishable: what it is made of, not when it was staged. */
export function groupDerivationHash(parts) {
  return sha256Hex(Buffer.from(groupDerivationText(parts)));
}

export { groupIdFor };

export function validateGroupDescriptor(descriptor, { groupName } = {}) {
  const fail = (message) => new GroupReleaseError("invalid_descriptor", message);
  if (!descriptor || descriptor.schema !== GROUP_SCHEMA) throw fail(`invalid group schema: ${descriptor?.schema}`);
  if (groupName && descriptor.group_name !== groupName) throw fail(`group name mismatch: ${descriptor.group_name}`);
  if (!Number.isInteger(descriptor.schema_major) || descriptor.schema_major < 1) throw fail("schema_major must be a positive integer");
  if (!Array.isArray(descriptor.members) || descriptor.members.length === 0) throw fail("group has no members");
  const seen = new Set();
  for (const m of descriptor.members) {
    if (!m?.dataset_id || !m.release_id || !m.manifest_sha256 || !m.release_doc_sha256 || !Number.isFinite(Date.parse(m.observed_at))) {
      throw fail(`incomplete group member: ${m?.dataset_id}`);
    }
    if (seen.has(m.dataset_id)) throw fail(`duplicate group member: ${m.dataset_id}`);
    seen.add(m.dataset_id);
    if (m.release_key !== releaseKeyFor(m.dataset_id, m.release_id)) throw fail(`release key mismatch: ${m.dataset_id}`);
  }
  const hash = groupDerivationHash({
    groupName: descriptor.group_name,
    schemaMajor: descriptor.schema_major,
    producerCommit: descriptor.producer?.commit ?? null,
    members: descriptor.members,
  });
  if (hash !== descriptor.derivation_hash) throw fail("derivation hash does not match the group's members");
  if (descriptor.group_id !== groupIdFor({ derivationHash: hash, members: descriptor.members })) {
    throw fail("group_id does not match the derivation hash");
  }
  return descriptor;
}

/** Read the group definition and its member dataset entries from the R2 registry. */
export function resolveGroupDefinition(registry, groupName) {
  const definition = registry?.release_groups?.[groupName];
  if (!definition) throw new Error(`release group ${groupName} is not declared in the registry`);
  const byId = new Map((registry.datasets || []).map((entry) => [entry.dataset_id, entry]));
  const members = definition.members.map((member) => {
    const dataset = byId.get(member.dataset_id);
    if (!dataset) throw new Error(`release group ${groupName} names unknown dataset ${member.dataset_id}`);
    return { ...member, paths: dataset.paths };
  });
  return { groupName, ...definition, members };
}

/** The reviewed freshness policy a member is validated against (source_contracts.json). */
export function readSourcePolicy(rootDir, policyId) {
  const contracts = JSON.parse(readFileSync(path.join(rootDir, "site/data/source_contracts.json"), "utf8"));
  const entry = (contracts.first_class_artifacts || []).find((item) => item.id === policyId);
  if (!entry) throw new Error(`source policy ${policyId} is not declared in site/data/source_contracts.json`);
  return entry;
}

function readMemberDocument(rootDir, member) {
  const abs = path.resolve(rootDir, member.document);
  return JSON.parse(readFileSync(abs, "utf8"));
}

/** Identity, freshness and shard-coverage checks for one member's input files. */
export function validateMemberInputs({ rootDir, member, policy, files, now, allowStale = false }) {
  const problems = [];
  const staleWarnings = [];
  const doc = readMemberDocument(rootDir, member);
  if (doc?.schema !== member.document_schema) {
    problems.push(`${member.dataset_id}: document schema ${doc?.schema} is not ${member.document_schema}`);
  }
  if (!policy.vintage_fields?.includes(member.vintage_field)) {
    problems.push(`${member.dataset_id}: ${member.vintage_field} is not a vintage field of source policy ${member.source_policy_id}`);
  }
  const vintage = Date.parse(doc?.[member.vintage_field]);
  if (!Number.isFinite(vintage)) {
    problems.push(`${member.dataset_id}: ${member.vintage_field} is missing or not a timestamp`);
  } else {
    const ageHours = (now.getTime() - vintage) / 3_600_000;
    if (vintage - now.getTime() > FUTURE_SKEW_MS) problems.push(`${member.dataset_id}: vintage is in the future`);
    if (ageHours > policy.hard_maximum_age_hours) {
      const msg = `${member.dataset_id}: vintage is ${ageHours.toFixed(1)}h old, past the ${policy.hard_maximum_age_hours}h hard maximum`;
      if (allowStale) {
        staleWarnings.push({
          dataset_id: member.dataset_id,
          age_hours: Number(ageHours.toFixed(1)),
          hard_maximum_age_hours: policy.hard_maximum_age_hours,
          message: msg,
        });
      } else {
        problems.push(msg);
      }
    }
  }
  if (member.shard_coverage) {
    const { field, path_key: pathKey, directory } = member.shard_coverage;
    const listed = (doc?.[field] || []).map((shard) => `data/${shard[pathKey]}`);
    const listedSet = new Set(listed);
    const present = new Map(files.map((f) => [f.servedPath, f]));
    for (const servedPath of listed) {
      const file = present.get(servedPath);
      if (!file) problems.push(`${member.dataset_id}: shard ${servedPath} is listed but not in the release files`);
      else {
        const declared = (doc[field] || []).find((shard) => `data/${shard[pathKey]}` === servedPath);
        if (Number.isInteger(declared?.bytes) && declared.bytes !== file.bytes.byteLength) {
          problems.push(`${member.dataset_id}: shard ${servedPath} is ${file.bytes.byteLength} bytes, manifest says ${declared.bytes}`);
        }
      }
    }
    for (const file of files) {
      if (file.servedPath.startsWith(`${directory}/`) && !listedSet.has(file.servedPath)) {
        problems.push(`${member.dataset_id}: ${file.servedPath} is in the release but not listed by the manifest`);
      }
    }
    if (listed.length === 0) problems.push(`${member.dataset_id}: manifest lists no shards`);
  }
  return { problems, staleWarnings, vintage: Number.isFinite(vintage) ? new Date(vintage).toISOString() : null };
}

async function putIfAbsentOrSame(store, key, bytes, what) {
  const existing = await store.getBytes(key);
  if (existing) {
    if (sha256Hex(existing) !== sha256Hex(bytes)) {
      throw new GroupReleaseError("hash_mismatch", `${what} ${key} already exists with different bytes`);
    }
    return false;
  }
  await store.put(key, bytes, JSON_TYPE);
  return true;
}

/**
 * Write a group descriptor once. The group id says what the group is made of,
 * and the descriptor also names the run that first staged it. A later run that
 * restages the same group (a catch-up run restoring a finished build) differs
 * only in that run id, so the published descriptor stands and is returned.
 * Any other difference is refused, and a published descriptor is never rewritten.
 */
async function putGroupDescriptor(store, key, descriptor) {
  const existing = await store.getBytes(key);
  if (existing) {
    let runId;
    try {
      runId = JSON.parse(existing.toString("utf8"))?.producer?.run_id;
    } catch {
      // Unreadable bytes are compared as they are, and refused below.
    }
    if (runId === null || typeof runId === "string") {
      descriptor = { ...descriptor, producer: { ...descriptor.producer, run_id: runId } };
    }
  }
  const bytes = jsonBytes(descriptor);
  const wrote = await putIfAbsentOrSame(store, key, bytes, "group descriptor");
  return { descriptor, bytes, wrote };
}

/** Extra reads of an object whose bytes came back wrong, before it counts as a problem. */
export const VERIFY_REREADS_ON_MISMATCH = 2;

/**
 * Prove each object by reading its bytes back: present, the digest it is named
 * for, and the length the release declares. Covers objects that were skipped
 * as already present, so a corrupt or vanished earlier blob is not trusted.
 *
 * A read that comes back with the wrong digest or length is read again, up to
 * `rereads` more times, because one bad transfer must not fail a whole stage.
 * Verification stays strict: an object is a problem only when every read is wrong,
 * and the problem carries what the last read looked like.
 */
export async function verifyObjectBytes(store, entries, concurrency = DEFAULT_CONCURRENCY, { rereads = VERIFY_REREADS_ON_MISMATCH } = {}) {
  const unique = new Map();
  for (const entry of entries) unique.set(entry.object_key, entry);
  const list = [...unique.values()];
  const results = await runWithConcurrency(list, concurrency, async (entry) => {
    let last = null;
    for (let attempt = 1; attempt <= 1 + rereads; attempt += 1) {
      const bytes = await store.getBytes(entry.object_key);
      if (!bytes) return { entry, problem: "missing" };
      const digest = sha256Hex(bytes);
      if (digest === entry.sha256 && bytes.byteLength === entry.bytes) return { entry, problem: null };
      last = {
        problem: digest !== entry.sha256 ? "digest_mismatch" : "length_mismatch",
        detail: `expected ${entry.bytes} bytes sha256 ${entry.sha256}, received ${bytes.byteLength} bytes sha256 ${digest} on read ${attempt} of ${1 + rereads}`,
      };
    }
    return { entry, ...last };
  });
  const bad = results.filter((r) => r.problem);
  return {
    mode: "bytes",
    objects: list.length,
    bytes: list.reduce((sum, e) => sum + e.bytes, 0),
    problems: bad.map((r) => ({ object_key: r.entry.object_key, problem: r.problem, ...(r.detail ? { detail: r.detail } : {}) })),
  };
}

/** One line per problem for an error message, with its read detail when it has one. */
function describeProblems(problems) {
  return problems.slice(0, 3).map((p) => `${p.object_key} ${p.problem}${p.detail ? ` (${p.detail})` : ""}`).join(", ");
}

async function verifyObjectPresence(store, entries, concurrency = DEFAULT_CONCURRENCY) {
  const unique = [...new Map(entries.map((e) => [e.object_key, e])).values()];
  const flags = await runWithConcurrency(unique, concurrency, (entry) => store.has(entry.object_key));
  return {
    mode: "presence",
    objects: unique.length,
    bytes: unique.reduce((sum, e) => sum + e.bytes, 0),
    problems: unique.filter((_, i) => !flags[i]).map((e) => ({ object_key: e.object_key, problem: "missing" })),
  };
}

async function writeReceipt(store, groupName, receipt, label) {
  const stamp = stampOf(new Date(receipt.at));
  const receiptId = `${receipt.group_id || "no-group"}-${label}-${stamp}`;
  const key = receiptKeyFor(groupName, receiptId);
  try {
    await store.put(key, jsonBytes(receipt), JSON_TYPE);
    return { ...receipt, receipt_key: key, receipt_persisted: true };
  } catch (error) {
    return { ...receipt, receipt_key: key, receipt_persisted: false, receipt_error: String(error?.message || error).slice(0, 200) };
  }
}

async function failure(store, groupName, code, message, base) {
  const receipt = await writeReceipt(store, groupName, {
    schema: RECEIPT_SCHEMA,
    kind: base.kind,
    status: "failed",
    failure_code: code,
    failure_message: message,
    group_name: groupName,
    group_id: base.group_id ?? null,
    channel: base.channel ?? null,
    active_group_id_unchanged: base.active_group_id ?? null,
    at: base.at,
  }, "failed");
  return new GroupReleaseError(code, message, { receipt });
}

/**
 * Stage one cohort. Reads the group's input files from `rootDir` (one warehouse
 * run), validates them against the source policy, uploads and verifies them,
 * and writes the immutable descriptor last. Touches no channel pointer.
 */
export async function stageReleaseGroup({
  store,
  rootDir,
  registry,
  groupName,
  producerCommit,
  runId = null,
  // determinism-lint: allow clock default staging instant for write-mode publication; callers and fixtures inject now
  now = () => new Date(),
  concurrency = DEFAULT_CONCURRENCY,
  policyFor = (member) => readSourcePolicy(rootDir, member.source_policy_id),
}) {
  if (!store) throw new Error("store is required");
  if (!producerCommit) throw new Error("producerCommit is required to stage a group");
  const definition = resolveGroupDefinition(registry, groupName);
  const stagedAt = now();
  const base = { kind: "stage", at: stagedAt.toISOString(), channel: null };

  const prepared = [];
  const problems = [];
  for (const member of definition.members) {
    const expanded = expandDatasetFiles(rootDir, member.paths);
    const hashed = hashDatasetFiles(expanded);
    const checked = validateMemberInputs({
      rootDir, member, policy: policyFor(member), files: hashed.map((h) => ({ servedPath: h.servedPath, bytes: h.bytes })), now: stagedAt,
    });
    problems.push(...checked.problems);
    prepared.push({ member, hashed, vintage: checked.vintage });
  }
  const vintages = prepared.map((p) => Date.parse(p.vintage)).filter(Number.isFinite);
  if (vintages.length === prepared.length) {
    const skewHours = (Math.max(...vintages) - Math.min(...vintages)) / 3_600_000;
    if (skewHours > definition.max_vintage_skew_hours) {
      problems.push(`members were not produced by one warehouse run: vintages differ by ${skewHours.toFixed(1)}h (limit ${definition.max_vintage_skew_hours}h)`);
    }
  }
  if (problems.length) throw await failure(store, groupName, "invalid_inputs", problems.join("; "), base);

  const memberRecords = [];
  const allEntries = [];
  try {
    // Upload only missing content-addressed blobs; the readback below proves them all.
    for (const { member, hashed, vintage } of prepared) {
      const unique = [...new Map(hashed.map((h) => [h.objectKey, h])).values()];
      const present = await runWithConcurrency(unique, concurrency, (item) => store.has(item.objectKey));
      const missing = unique.filter((_, i) => !present[i]);
      await runWithConcurrency(missing, concurrency, (item) => store.put(item.objectKey, item.bytes, {
        contentType: item.meta.content_type,
        contentEncoding: item.meta.content_encoding,
      }));
      const entries = hashed.map((h) => h.entry);
      allEntries.push(...entries);
      const manifestSha = sha256Hex(Buffer.from(JSON.stringify(entries)));
      const releaseId = `${stampOf(new Date(vintage))}-${manifestSha.slice(0, 12)}`;
      const release = validateReleaseManifest({
        schema: RELEASE_SCHEMA,
        dataset_id: member.dataset_id,
        release_id: releaseId,
        observed_at: vintage,
        manifest_sha256: manifestSha,
        files: entries,
      });
      const releaseBytes = jsonBytes(release);
      const releaseKey = releaseKeyFor(member.dataset_id, releaseId);
      await putIfAbsentOrSame(store, releaseKey, releaseBytes, "release manifest");
      memberRecords.push({
        dataset_id: member.dataset_id,
        release_id: releaseId,
        release_key: releaseKey,
        manifest_sha256: manifestSha,
        release_doc_sha256: sha256Hex(releaseBytes),
        observed_at: vintage,
        file_count: entries.length,
        total_bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
      });
    }
  } catch (error) {
    if (error instanceof GroupReleaseError) throw error;
    throw await failure(store, groupName, "partial_upload", `staging stopped before the group was complete: ${error?.message || error}`, base);
  }

  const verification = await verifyObjectBytes(store, allEntries, concurrency);
  if (verification.problems.length) {
    throw await failure(store, groupName, "object_verification_failed",
      `${verification.problems.length} object(s) failed readback: ${describeProblems(verification.problems)}`, base);
  }

  memberRecords.sort((a, b) => a.dataset_id.localeCompare(b.dataset_id));
  const derivationHash = groupDerivationHash({ groupName, schemaMajor: definition.schema_major, producerCommit, members: memberRecords });
  const groupId = groupIdFor({ derivationHash, members: memberRecords });
  const candidate = validateGroupDescriptor({
    schema: GROUP_SCHEMA,
    group_name: groupName,
    group_id: groupId,
    schema_major: definition.schema_major,
    producer: { commit: producerCommit, run_id: runId },
    members: memberRecords,
    derivation_hash: derivationHash,
  }, { groupName });
  const descriptorKey = groupKeyFor(groupName, groupId);
  const { descriptor, bytes: descriptorBytes, wrote } = await putGroupDescriptor(store, descriptorKey, candidate);
  const readback = await store.getBytes(descriptorKey);
  if (!readback || sha256Hex(readback) !== sha256Hex(descriptorBytes)) {
    throw await failure(store, groupName, "hash_mismatch", "group descriptor failed readback", { ...base, group_id: groupId });
  }

  return writeReceipt(store, groupName, {
    schema: RECEIPT_SCHEMA,
    kind: "stage",
    status: "staged",
    activated: false,
    group_name: groupName,
    group_id: groupId,
    descriptor_key: descriptorKey,
    descriptor_sha256: sha256Hex(descriptorBytes),
    already_staged: !wrote,
    derivation_hash: derivationHash,
    schema_major: definition.schema_major,
    producer: descriptor.producer,
    run_id: runId,
    members: memberRecords,
    object_verification: { mode: verification.mode, objects: verification.objects, bytes: verification.bytes, problems: 0 },
    at: stagedAt.toISOString(),
  }, "staged");
}

function channelDigest(bytes) {
  return bytes ? sha256Hex(bytes) : null;
}

function parseChannel(bytes) {
  return bytes ? JSON.parse(bytes.toString("utf8")) : null;
}

/** Load and verify a staged group: descriptor integrity, member releases, and objects. */
async function loadVerifiedGroup(store, groupName, groupId, { verifyBytes, concurrency }) {
  const descriptorKey = groupKeyFor(groupName, groupId);
  const descriptorBytes = await store.getBytes(descriptorKey);
  if (!descriptorBytes) throw new GroupReleaseError("not_staged", `group ${groupName}@${groupId} has not been staged`);
  let descriptor;
  try {
    descriptor = validateGroupDescriptor(JSON.parse(descriptorBytes.toString("utf8")), { groupName });
  } catch (error) {
    if (error instanceof GroupReleaseError) throw error;
    throw new GroupReleaseError("invalid_descriptor", `group descriptor is unreadable: ${error.message}`);
  }
  if (descriptor.group_id !== groupId) throw new GroupReleaseError("invalid_descriptor", "descriptor group_id does not match its key");
  const entries = [];
  const releases = [];
  for (const m of descriptor.members) {
    const bytes = await store.getBytes(m.release_key);
    if (!bytes) throw new GroupReleaseError("partial_group", `member release ${m.release_key} is missing`);
    if (sha256Hex(bytes) !== m.release_doc_sha256) throw new GroupReleaseError("hash_mismatch", `member release ${m.release_key} does not match the descriptor`);
    const release = validateReleaseManifest(JSON.parse(bytes.toString("utf8")));
    if (release.manifest_sha256 !== m.manifest_sha256 || release.release_id !== m.release_id) {
      throw new GroupReleaseError("hash_mismatch", `member release ${m.release_key} disagrees with the descriptor`);
    }
    entries.push(...release.files);
    releases.push(release);
  }
  const verification = verifyBytes
    ? await verifyObjectBytes(store, entries, concurrency)
    : await verifyObjectPresence(store, entries, concurrency);
  if (verification.problems.length) {
    throw new GroupReleaseError("missing_object",
      `${verification.problems.length} object(s) failed ${verification.mode} verification: ${describeProblems(verification.problems)}`);
  }
  return { descriptor, descriptorSha256: sha256Hex(descriptorBytes), descriptorKey, releases, verification };
}

/** Everything in a channel document that a group switch must leave byte-identical. */
function outsideGroup(channelDoc, memberIds, groupName) {
  return {
    datasets: Object.fromEntries(Object.entries(channelDoc?.datasets || {}).filter(([id]) => !memberIds.has(id))),
    routes: Object.fromEntries(Object.entries(channelDoc?.routes || {}).filter(([, entry]) => !memberIds.has(entry?.dataset_id))),
    groups: Object.fromEntries(Object.entries(channelDoc?.groups || {}).filter(([name]) => name !== groupName)),
  };
}

function groupEntryFor({ descriptor, descriptorKey, descriptorSha256, activatedAt, previousGroupId }) {
  return {
    group_id: descriptor.group_id,
    descriptor_key: descriptorKey,
    descriptor_sha256: descriptorSha256,
    derivation_hash: descriptor.derivation_hash,
    schema_major: descriptor.schema_major,
    producer_commit: descriptor.producer?.commit ?? null,
    members: Object.fromEntries(descriptor.members.map((m) => [m.dataset_id, m.release_id])),
    observed_at: Object.fromEntries(descriptor.members.map((m) => [m.dataset_id, m.observed_at])),
    activated_at: activatedAt,
    previous_group_id: previousGroupId,
  };
}

/** True when the channel document already routes every member to the group's releases. */
function channelMatchesGroup(channelDoc, descriptor, releases) {
  const entry = channelDoc?.groups?.[descriptor.group_name];
  if (entry?.group_id !== descriptor.group_id) return false;
  for (const release of releases) {
    if (channelDoc.datasets?.[release.dataset_id]?.release_id !== release.release_id) return false;
    for (const file of release.files) {
      const route = channelDoc.routes?.[file.served_path];
      if (!route || route.release_id !== release.release_id || route.sha256 !== file.sha256 || route.dataset_id !== release.dataset_id) return false;
    }
  }
  return true;
}

async function switchGroup({
  kind,
  store,
  channel,
  groupName,
  groupId,
  lockDir,
  repoRoot,
  waitMs,
  now,
  verifyBytes,
  concurrency,
  appCommit,
  writer,
  resolveTarget,
}) {
  return withWriterLock({
    storeIdentity: store.identity,
    channel,
    lockDir,
    repoRoot,
    purpose: `group-${kind}`,
    waitMs,
  }, async (lock) => {
    const startedAt = now();
    const base = { kind, at: startedAt.toISOString(), channel, group_id: groupId };

    // First pointer I/O happens only after the lock is held.
    const beforeBytes = await store.getBytes(channelKeyFor(channel));
    const before = parseChannel(beforeBytes);
    const active = before?.groups?.[groupName] || null;
    base.active_group_id = active?.group_id ?? null;
    const fail = (code, message) => failure(store, groupName, code, message, base);

    const targetId = resolveTarget(active, groupId);
    if (!targetId) throw await fail("no_target", `no ${groupName} group to ${kind} to`);
    base.group_id = targetId;

    let loaded;
    try {
      loaded = await loadVerifiedGroup(store, groupName, targetId, { verifyBytes, concurrency });
    } catch (error) {
      if (error instanceof GroupReleaseError) throw await fail(error.code, error.message);
      throw error;
    }
    const { descriptor, descriptorKey, descriptorSha256, releases, verification } = loaded;
    const memberIds = new Set(descriptor.members.map((m) => m.dataset_id));

    if (active && channelMatchesGroup(before, descriptor, releases)) {
      return writeReceipt(store, groupName, {
        schema: RECEIPT_SCHEMA, kind, status: "already_active", group_name: groupName, group_id: targetId,
        previous_group_id: active.previous_group_id ?? null, channel, resolution: "pointer_already_names_group",
        channel_sha256: channelDigest(beforeBytes), at: startedAt.toISOString(),
      }, "already-active");
    }
    if (active && active.schema_major !== descriptor.schema_major) {
      throw await fail("schema_incompatible", `active ${groupName} group is schema major ${active.schema_major}; ${targetId} is ${descriptor.schema_major}`);
    }
    for (const [name, other] of Object.entries(before?.groups || {})) {
      if (name === groupName) continue;
      if ([...memberIds].some((id) => Object.hasOwn(other?.members || {}, id))) {
        throw await fail("group_collision", `a member dataset is already owned by active group ${name}`);
      }
    }
    if (kind === "promote") {
      // Compare with what the channel serves now: the active group's vintage, or
      // the dataset's own release when it was last published alone.
      const older = descriptor.members.filter((m) => {
        const current = active?.observed_at?.[m.dataset_id] ?? before?.datasets?.[m.dataset_id]?.observed_at;
        return current && Date.parse(m.observed_at) < Date.parse(current);
      });
      if (older.length) {
        throw await fail("stale_observation", `${older.map((m) => m.dataset_id).join(", ")} observed earlier than the active group; use rollback to move back`);
      }
    }

    let next;
    try {
      next = before;
      for (const release of releases) {
        next = applyReleaseToChannel(next, release, { updatedAt: startedAt.toISOString() });
      }
    } catch (error) {
      throw await fail("group_collision", error.message);
    }
    next = {
      ...next,
      groups: {
        ...(next.groups || {}),
        [groupName]: groupEntryFor({
          descriptor, descriptorKey, descriptorSha256,
          activatedAt: startedAt.toISOString(),
          previousGroupId: active?.group_id ?? null,
        }),
      },
    };

    // Narrow the window for an out-of-band writer: the pointer must still be what we read.
    const recheck = await store.getBytes(channelKeyFor(channel));
    if (channelDigest(recheck) !== channelDigest(beforeBytes)) {
      throw await fail("channel_changed", "the channel pointer changed while the group was being prepared; nothing was written");
    }
    lock.assertHeld();

    const nextBytes = jsonBytes(next);
    let putError = null;
    try {
      await store.put(channelKeyFor(channel), nextBytes, JSON_TYPE);
    } catch (error) {
      putError = error;
    }

    // Activation is proven by reading the pointer back, never by the PUT acknowledgement.
    let afterBytes;
    try {
      afterBytes = await store.getBytes(channelKeyFor(channel));
    } catch (error) {
      throw new GroupReleaseError("readback_failed",
        `could not read the channel pointer back after the write${putError ? " (the write also reported an error)" : ""}; activation is unconfirmed: ${error.message}`,
        { cause: error });
    }
    const after = parseChannel(afterBytes);
    const applied = after && channelMatchesGroup(after, descriptor, releases);
    if (!applied) {
      const unchanged = channelDigest(afterBytes) === channelDigest(beforeBytes);
      throw await fail(unchanged ? "not_applied" : "unexpected_channel_state",
        unchanged
          ? `the pointer still names ${active?.group_id ?? "no group"}${putError ? `; the write failed: ${putError.message}` : ""}`
          : "the pointer changed but does not name the requested group; not recording success");
    }
    const preservedBefore = outsideGroup(before, memberIds, groupName);
    const preservedAfter = outsideGroup(after, memberIds, groupName);
    if (canonicalJson(preservedBefore) !== canonicalJson(preservedAfter)) {
      throw await fail("unexpected_channel_state", "routes or datasets outside the group changed during activation; not recording success");
    }

    return writeReceipt(store, groupName, {
      schema: RECEIPT_SCHEMA,
      kind,
      status: kind === "rollback" ? "rolled_back" : "promoted",
      activated: true,
      resolution: putError ? "applied_after_uncertain_put" : "applied",
      group_name: groupName,
      group_id: targetId,
      previous_group_id: active?.group_id ?? null,
      channel,
      derivation_hash: descriptor.derivation_hash,
      schema_major: descriptor.schema_major,
      provenance: {
        producer_commit: descriptor.producer?.commit ?? null,
        producer_run_id: descriptor.producer?.run_id ?? null,
        app_commit: appCommit ?? null,
        observed_at: Object.fromEntries(descriptor.members.map((m) => [m.dataset_id, m.observed_at])),
        releases: Object.fromEntries(descriptor.members.map((m) => [m.dataset_id, m.release_id])),
      },
      object_verification: { mode: verification.mode, objects: verification.objects, bytes: verification.bytes, problems: 0 },
      channel_sha256_before: channelDigest(beforeBytes),
      channel_sha256_after: channelDigest(afterBytes),
      preserved: { other_datasets: Object.keys(preservedAfter.datasets).length, other_routes: Object.keys(preservedAfter.routes).length },
      writer: { id: writer ?? null, lock_key: lock.key, pid: lock.pid },
      at: startedAt.toISOString(),
    }, kind === "rollback" ? "rolled-back" : "promoted");
  });
}

const switchDefaults = {
  channel: "production",
  lockDir: undefined,
  repoRoot: null,
  waitMs: 0,
  // determinism-lint: allow clock default promote/rollback instant for write-mode publication; callers and fixtures inject now
  now: () => new Date(),
  verifyBytes: false,
  concurrency: DEFAULT_CONCURRENCY,
  appCommit: null,
  writer: null,
};

/**
 * Replace one member of the active group with bytes from this run, keeping
 * every other member's already verified release. A lone dataset publish would
 * split the cohort, and staging the whole group from disk would rebuild
 * members this run did not acquire. The new observation must not be earlier
 * than the member the channel serves.
 */
export async function stageGroupMemberAdvance({
  store,
  rootDir,
  channel = "production",
  datasetId,
  paths,
  observedAt,
  expectedPreviousRelease = null,
  producerCommit,
  runId = null,
  // determinism-lint: allow clock default staging instant for write-mode publication; callers and fixtures inject now
  now = () => new Date(),
  concurrency = DEFAULT_CONCURRENCY,
}) {
  if (!store) throw new Error("store is required");
  if (!producerCommit) throw new Error("producerCommit is required to stage a group member advance");
  if (!datasetId || !paths?.length) throw new Error("datasetId and paths are required");
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) throw new Error("observedAt is required");
  const channelDoc = await store.getJson(channelKeyFor(channel));
  const owner = activeGroupOwning(channelDoc, datasetId);
  if (!owner) throw new Error(`dataset ${datasetId} is not a member of an active release group`);
  const servedRelease = owner.members?.[datasetId];
  if (expectedPreviousRelease && servedRelease !== expectedPreviousRelease) {
    throw new Error(`active release of ${datasetId} changed during acquisition`);
  }
  const servedObserved = owner.observed_at?.[datasetId];
  if (servedObserved && observedMs < Date.parse(servedObserved)) {
    throw new Error(`refusing to move ${datasetId} backwards from ${servedObserved} to ${observedAt}`);
  }
  const descriptorBytes = await store.getBytes(owner.descriptor_key);
  if (!descriptorBytes) throw new Error(`active group descriptor missing for ${owner.name}`);
  const descriptor = validateGroupDescriptor(JSON.parse(descriptorBytes.toString("utf8")), { groupName: owner.name });
  const expanded = expandDatasetFiles(rootDir, paths);
  const hashed = hashDatasetFiles(expanded);
  if (!hashed.length) throw new Error(`no files matched for dataset ${datasetId}`);
  const entries = hashed.map((item) => item.entry);
  const manifestSha = sha256Hex(Buffer.from(JSON.stringify(entries)));
  const observed = new Date(observedMs).toISOString();
  const releaseId = `${stampOf(new Date(observedMs))}-${manifestSha.slice(0, 12)}`;
  const current = descriptor.members.find((member) => member.dataset_id === datasetId);
  if (current?.manifest_sha256 === manifestSha && current.observed_at === observed && current.release_id === servedRelease) {
    return {
      changed: false,
      group_name: owner.name,
      group_id: descriptor.group_id,
      dataset_id: datasetId,
      release_id: current.release_id,
    };
  }
  const unique = [...new Map(hashed.map((item) => [item.objectKey, item])).values()];
  const present = await runWithConcurrency(unique, concurrency, (item) => store.has(item.objectKey));
  const missing = unique.filter((_, index) => !present[index]);
  await runWithConcurrency(missing, concurrency, (item) => store.put(item.objectKey, item.bytes, {
    contentType: item.meta.content_type,
    contentEncoding: item.meta.content_encoding,
  }));
  const release = validateReleaseManifest({
    schema: RELEASE_SCHEMA,
    dataset_id: datasetId,
    release_id: releaseId,
    observed_at: observed,
    manifest_sha256: manifestSha,
    files: entries,
  });
  const releaseBytes = jsonBytes(release);
  const releaseKey = releaseKeyFor(datasetId, releaseId);
  await putIfAbsentOrSame(store, releaseKey, releaseBytes, "release manifest");
  const advanced = {
    dataset_id: datasetId,
    release_id: releaseId,
    release_key: releaseKey,
    manifest_sha256: manifestSha,
    release_doc_sha256: sha256Hex(releaseBytes),
    observed_at: observed,
    file_count: entries.length,
    total_bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
  };
  const memberRecords = descriptor.members
    .map((member) => (member.dataset_id === datasetId ? advanced : member))
    .sort((left, right) => left.dataset_id.localeCompare(right.dataset_id));
  const stagedAt = now();
  const derivationHash = groupDerivationHash({
    groupName: owner.name,
    schemaMajor: descriptor.schema_major,
    producerCommit,
    members: memberRecords,
  });
  const groupId = groupIdFor({ derivationHash, members: memberRecords });
  const next = validateGroupDescriptor({
    schema: GROUP_SCHEMA,
    group_name: owner.name,
    group_id: groupId,
    schema_major: descriptor.schema_major,
    producer: { commit: producerCommit, run_id: runId },
    members: memberRecords,
    derivation_hash: derivationHash,
  }, { groupName: owner.name });
  const descriptorKey = groupKeyFor(owner.name, groupId);
  await putGroupDescriptor(store, descriptorKey, next);
  return {
    changed: true,
    group_name: owner.name,
    group_id: groupId,
    dataset_id: datasetId,
    release_id: releaseId,
    previous_release_id: servedRelease,
    descriptor_key: descriptorKey,
    at: stagedAt.toISOString(),
  };
}

/** Activate a staged group. See the module comment for the contract. */
export function promoteReleaseGroup({ store, groupName, groupId, ...rest }) {
  if (!store?.identity) throw new Error("store must expose an identity for the writer lock");
  if (!groupId) throw new Error("groupId is required");
  return switchGroup({
    ...switchDefaults, ...rest, kind: "promote", store, groupName, groupId,
    resolveTarget: (_active, requested) => requested,
  });
}

/** Re-activate a previously staged and verified group (default: the one before the active group). */
export function rollbackReleaseGroup({ store, groupName, targetGroupId = null, ...rest }) {
  if (!store?.identity) throw new Error("store must expose an identity for the writer lock");
  return switchGroup({
    ...switchDefaults, ...rest, kind: "rollback", store, groupName, groupId: targetGroupId,
    resolveTarget: (active, requested) => requested || active?.previous_group_id || null,
  });
}
