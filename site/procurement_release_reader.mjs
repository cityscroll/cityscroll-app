/**
 * Request-time reader for one immutable procurement release group.
 *
 * The shared procurement read model (a manifest plus bounded shards) and the
 * award links beside it are published to the R2 data plane as one release
 * group. A reader that fetched the manifest from "the current data" and then
 * each shard from "the current data" could straddle a promotion and stitch two
 * generations together. This module closes that gap:
 *
 *   1. resolve the mutable head ONCE and choose one group id from it;
 *   2. check that group is eligible (schema major this deploy understands,
 *      required members present, vintage inside the declared age limit);
 *   3. read the manifest and every shard from that group's own immutable URLs,
 *      checking each response names the same group and the digest and length
 *      the group's descriptor lists for that path.
 *
 * When the current group cannot supply a complete answer (head or descriptor
 * unreadable, a member missing or corrupt, a schema this deploy does not read,
 * a vintage past its limit) the reader moves to the whole previous group, never
 * to a mix. If no group is eligible it throws `no_eligible_group`; callers keep
 * their existing unavailable state. Nothing here contacts a publisher.
 *
 * Both the Pages edge (over HTTP to the fixed apex data origin) and the Worker
 * (in process, over the bucket binding) read through a `transport(path)` that
 * returns a Response, so the two surfaces share one resolver and one selector.
 * The public group history lists promoted group ids newest-first so a checkout
 * can select a group whose sealed source cohort matches its pinned inputs.
 */
import { PUBLIC_GROUP_ID_RE } from "../worker/src/lib/data_plane_manifest.mjs";
import { procurementShardPathForId } from "./procurement_read_model_shards.mjs";

export const PROCUREMENT_GROUP_ORIGIN = "https://api.cityscroll.org";
export const PROCUREMENT_GROUP_HEAD_PATH = "/data/releases/procurement/head.json";
export const PROCUREMENT_GROUP_HEAD_SCHEMA = "cityscroll.procurement_group_head.v1";
export const PROCUREMENT_GROUP_HISTORY_PATH = "/data/releases/procurement/history.json";
export const PROCUREMENT_GROUP_HISTORY_SCHEMA = "cityscroll.procurement_group_history.v1";
export const PROCUREMENT_GROUP_VIEW_SCHEMA = "cityscroll.procurement_group_descriptor.v1";
export const PROCUREMENT_MANIFEST_MEMBER_PATH = "shared_procurement_read_model.json";
export const PROCUREMENT_MANIFEST_SCHEMA = "cityscroll.shared_procurement_read_model.v1";
export const PROCUREMENT_MANIFEST_DATASET = "shared-procurement-read-model";
/** Schema majors this deploy reads. A breaking major is staged beside the old group and ships with its reader. */
export const SUPPORTED_GROUP_SCHEMA_MAJORS = Object.freeze([1]);
/**
 * Hard maximum vintage age per member, mirroring the reviewed source policy the
 * registry names for it (`contracts-procurement-rows`, `contracts-award-links`).
 * A test holds these equal to site/data/source_contracts.json.
 */
export const PROCUREMENT_GROUP_MAX_AGE_HOURS = Object.freeze({
  "shared-procurement-read-model": 720,
  "money-award-links": 36,
});

/** Errors a caller may treat as "this group cannot answer"; the reader moves to the previous whole group. */
const GROUP_FAILURE_CODES = new Set([
  "descriptor_unavailable",
  "incompatible_schema",
  "stale_group",
  "member_missing",
  "member_unavailable",
  "hash_mismatch",
  "group_mismatch",
  "manifest_invalid",
]);

export class ProcurementGroupError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ProcurementGroupError";
    this.code = code;
    this.details = details;
  }
}

export function procurementGroupReadsEnabled(env) {
  return env?.PROCUREMENT_GROUP_READS === "true";
}

/** HTTP transport to the fixed apex data origin (the Pages edge). Immutable reads may be edge-cached; the head never is. */
export function createHttpGroupTransport({ origin = PROCUREMENT_GROUP_ORIGIN, fetchImpl = (...args) => fetch(...args) } = {}) {
  return (path, { immutable = true } = {}) => fetchImpl(new URL(path, origin).toString(), {
    headers: { Accept: "application/json" },
    ...(immutable ? { cf: { cacheTtl: 86400, cacheEverything: true } } : {}),
  });
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function jsonOf(response, what) {
  try {
    return await response.json();
  } catch {
    throw new ProcurementGroupError("descriptor_unavailable", `${what} is not valid JSON`);
  }
}

function describeMember(view, memberDataset) {
  return (view.members || []).find((member) => member.dataset_id === memberDataset) || null;
}

function checkEligibility(view, groupId, { now, requiredMembers, maxAgeHours, supportedMajors, allowStale = false }) {
  if (view?.schema !== PROCUREMENT_GROUP_VIEW_SCHEMA || view.group_id !== groupId) {
    throw new ProcurementGroupError("group_mismatch", `descriptor does not describe group ${groupId}`);
  }
  if (!supportedMajors.includes(view.schema_major)) {
    throw new ProcurementGroupError("incompatible_schema", `group ${groupId} is schema major ${view.schema_major}`);
  }
  const staleMembers = [];
  for (const dataset of requiredMembers) {
    const member = describeMember(view, dataset);
    if (!member) throw new ProcurementGroupError("member_missing", `group ${groupId} has no ${dataset} member`);
    const observed = Date.parse(member.observed_at);
    const limit = maxAgeHours[dataset];
    if (!Number.isFinite(observed)) throw new ProcurementGroupError("stale_group", `${dataset} has no usable vintage`);
    const ageHours = (now() - observed) / 3_600_000;
    if (Number.isFinite(limit) && ageHours > limit) {
      if (!allowStale) {
        throw new ProcurementGroupError("stale_group", `${dataset} is past its ${limit}h limit in group ${groupId}`);
      }
      staleMembers.push({
        dataset_id: dataset,
        observed_at: member.observed_at,
        age_hours: Number(ageHours.toFixed(1)),
        limit_hours: limit,
        message: `${dataset} is past its ${limit}h limit in group ${groupId}`,
      });
    }
  }
  return staleMembers;
}

function groupHandle({ transport, view, verifyBytes, staleMembers = [] }) {
  const groupId = view.group_id;
  const listed = new Map();
  for (const member of view.members) for (const file of member.files) listed.set(file.path, { ...file, dataset_id: member.dataset_id });
  const reads = { requests: 0 };

  /** The response for one listed path, after the group, digest and length the group lists have been checked. */
  async function fetchListed(memberPath) {
    const file = listed.get(memberPath);
    if (!file) throw new ProcurementGroupError("member_missing", `${memberPath} is not part of group ${groupId}`);
    let response;
    try {
      reads.requests += 1;
      response = await transport(`/data/releases/procurement/${groupId}/${memberPath}`, { immutable: true });
    } catch (error) {
      throw new ProcurementGroupError("member_unavailable", `${memberPath} could not be read from group ${groupId}: ${error?.message || error}`);
    }
    if (!response?.ok) {
      throw new ProcurementGroupError("member_unavailable", `${memberPath} answered ${response?.status} from group ${groupId}`);
    }
    if (response.headers.get("x-cityscroll-data-group") !== groupId) {
      throw new ProcurementGroupError("group_mismatch", `${memberPath} was not served from group ${groupId}`);
    }
    if (response.headers.get("x-cityscroll-data-sha256") !== file.sha256) {
      throw new ProcurementGroupError("hash_mismatch", `${memberPath} does not carry the digest group ${groupId} lists`);
    }
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null && Number(declaredLength) !== file.bytes) {
      throw new ProcurementGroupError("hash_mismatch", `${memberPath} declares ${declaredLength} bytes; group ${groupId} lists ${file.bytes}`);
    }
    return { response, file, declaredLength };
  }

  async function checkedBytes(memberPath, response, file) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== file.bytes) {
      throw new ProcurementGroupError("hash_mismatch", `${memberPath} is ${bytes.byteLength} bytes; group ${groupId} lists ${file.bytes}`);
    }
    if (verifyBytes && await sha256Hex(bytes) !== file.sha256) {
      throw new ProcurementGroupError("hash_mismatch", `${memberPath} bytes do not match group ${groupId}'s digest`);
    }
    return bytes;
  }

  /** The member's exact bytes, length-checked and, when the reader verifies bytes, digest-checked. */
  async function readBytes(memberPath) {
    const { response, file } = await fetchListed(memberPath);
    return checkedBytes(memberPath, response, file);
  }

  async function readJson(memberPath) {
    const { response, file, declaredLength } = await fetchListed(memberPath);
    try {
      if (!verifyBytes && declaredLength !== null) {
        // The route names this object's digest and length, and the group's own
        // descriptor lists the same pair: decode without a second copy of a
        // multi-megabyte body. Byte-level proof is the hydrator's job.
        return await response.json();
      }
      return JSON.parse(new TextDecoder().decode(await checkedBytes(memberPath, response, file)));
    } catch (error) {
      if (error instanceof ProcurementGroupError) throw error;
      throw new ProcurementGroupError("manifest_invalid", `${memberPath} is not valid JSON`);
    }
  }

  return Object.freeze({
    groupId,
    schemaMajor: view.schema_major,
    derivationHash: view.derivation_hash,
    view,
    reads,
    staleMembers,
    readJson,
    readBytes,
    fileInfo: (memberPath) => listed.get(memberPath) || null,
    /** `/data/<path>` → the same path read from this group. The adapter for loaders written against the live data path. */
    readDataPath: (dataPath) => readJson(String(dataPath).replace(/^\/?data\//, "")),
  });
}

/**
 * Resolve the head once and return candidate groups in preference order
 * (active, then its predecessor). Each is `{ groupId, open() }`; `open()`
 * fetches and checks that group's descriptor.
 */
export async function resolveGroupCandidates({ transport, now, requiredMembers = [PROCUREMENT_MANIFEST_DATASET],
  maxAgeHours = PROCUREMENT_GROUP_MAX_AGE_HOURS, supportedMajors = SUPPORTED_GROUP_SCHEMA_MAJORS, verifyBytes = false, pinnedGroupId = null, candidateGroupIds = null, allowStale = false }) {
  if (typeof now !== "function") throw new Error("resolveGroupCandidates requires the caller's clock as now()");
  let ids;
  if (candidateGroupIds) {
    ids = [...new Set(candidateGroupIds)].filter((groupId) => PUBLIC_GROUP_ID_RE.test(String(groupId || "")));
  } else if (pinnedGroupId) {
    ids = [pinnedGroupId];
  } else {
    let head;
    try {
      const response = await transport(PROCUREMENT_GROUP_HEAD_PATH, { immutable: false });
      if (!response?.ok) throw new ProcurementGroupError("descriptor_unavailable", `group head answered ${response?.status}`);
      head = await jsonOf(response, "group head");
    } catch (error) {
      if (error instanceof ProcurementGroupError) throw new ProcurementGroupError("no_eligible_group", error.message, { reasons: [error.message] });
      throw new ProcurementGroupError("no_eligible_group", `group head is unreachable: ${error?.message || error}`, { reasons: [String(error?.message || error)] });
    }
    if (head?.schema !== PROCUREMENT_GROUP_HEAD_SCHEMA || !PUBLIC_GROUP_ID_RE.test(String(head.group_id || ""))) {
      throw new ProcurementGroupError("no_eligible_group", "group head is not a valid procurement head", { reasons: ["invalid head"] });
    }
    ids = [head.group_id];
    if (PUBLIC_GROUP_ID_RE.test(String(head.previous_group_id || "")) && head.previous_group_id !== head.group_id) ids.push(head.previous_group_id);
  }
  return ids.map((groupId) => ({
    groupId,
    async open() {
      let response;
      try {
        response = await transport(`/data/releases/procurement/${groupId}/descriptor.json`, { immutable: true });
      } catch (error) {
        throw new ProcurementGroupError("descriptor_unavailable", `descriptor for ${groupId} is unreachable: ${error?.message || error}`);
      }
      if (!response?.ok) throw new ProcurementGroupError("descriptor_unavailable", `descriptor for ${groupId} answered ${response?.status}`);
      const view = await jsonOf(response, `descriptor for ${groupId}`);
      const staleMembers = checkEligibility(view, groupId, { now, requiredMembers, maxAgeHours, supportedMajors, allowStale });
      return groupHandle({ transport, view, verifyBytes, staleMembers });
    },
  }));
}

/**
 * Run `read(group)` against one eligible group. When that group cannot answer
 * completely, retry on the whole previous group; never combine the two. A
 * `read` that returns (including `null` for "no such record") is final.
 * Throws `no_eligible_group` with the reason for each group tried.
 */
export async function withProcurementGroup(options, read) {
  const candidates = await resolveGroupCandidates(options);
  const reasons = [];
  for (const candidate of candidates) {
    try {
      const group = await candidate.open();
      const value = await read(group);
      return { group_id: group.groupId, value };
    } catch (error) {
      if (!(error instanceof ProcurementGroupError) || !GROUP_FAILURE_CODES.has(error.code)) throw error;
      reasons.push(`${candidate.groupId}: ${error.code}`);
    }
  }
  throw new ProcurementGroupError("no_eligible_group", `no eligible procurement group (${reasons.join("; ")})`, { reasons });
}

/** The group a procurement record is read from, with the existing shard selector. Mirrors the Pages edge's shape. */
export async function readProcurementObject(group, id) {
  const manifest = await group.readJson(PROCUREMENT_MANIFEST_MEMBER_PATH);
  if (manifest?.schema !== PROCUREMENT_MANIFEST_SCHEMA) {
    throw new ProcurementGroupError("manifest_invalid", `manifest schema ${manifest?.schema} is not ${PROCUREMENT_MANIFEST_SCHEMA}`);
  }
  if (Array.isArray(manifest.rows)) {
    const object = manifest.rows.find((row) => row?.procurement_id === id);
    return object ? {
      object,
      observations: manifest.observations,
      sources: manifest.sources,
      lookupReceipt: object.procurement_source_lookup_receipt || null,
      generated_at: manifest.generated_at,
    } : null;
  }
  const relativeShardPath = procurementShardPathForId(manifest, id);
  if (!relativeShardPath) return null;
  const declared = (manifest.shards || []).find((shard) => shard?.path === relativeShardPath);
  if (!declared) throw new ProcurementGroupError("manifest_invalid", `manifest routes ${id} to an unlisted shard ${relativeShardPath}`);
  const listedShard = group.fileInfo(relativeShardPath);
  if (Number.isInteger(declared.bytes) && listedShard && declared.bytes !== listedShard.bytes) {
    throw new ProcurementGroupError("hash_mismatch", `${relativeShardPath} is ${listedShard.bytes} bytes in the group; the manifest declares ${declared.bytes}`);
  }
  const shard = await group.readJson(relativeShardPath);
  if (!Array.isArray(shard?.rows)) throw new ProcurementGroupError("manifest_invalid", `${relativeShardPath} has no rows`);
  const object = shard.rows.find((row) => row?.procurement_id === id);
  // The manifest names this shard for the id, so a shard without it is a broken
  // group, not an absent record: it must not read as an honest "not found".
  if (!object) throw new ProcurementGroupError("manifest_invalid", `${relativeShardPath} does not hold ${id}`);
  return {
    object,
    observations: shard.observations,
    sources: manifest.sources,
    lookupReceipt: object.procurement_source_lookup_receipt || null,
    generated_at: manifest.generated_at,
  };
}
