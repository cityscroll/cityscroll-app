// Read one contract's lifecycle spine from the published Contracts detail
// shards without loading the filter tier. The manifest names each detail
// shard's id range, so a single object costs the manifest plus one bounded
// shard. Used by the Notice API and the rendered Notice document, which know a
// notice's exact procurement id but not a detail-shard position.

import {
  PROCUREMENT_BROWSE_CAPABILITY_DETAIL_SHARD_SCHEMA,
  PROCUREMENT_BROWSE_CAPABILITY_INDEX_PATH,
  PROCUREMENT_BROWSE_CAPABILITY_INDEX_SCHEMA,
  procurementBrowseCapabilityDetailShardCandidates,
} from "./procurement_browse_capability_read.mjs";
import { isContractSignalList } from "./procurement_contract_signals.mjs";

const LIFECYCLE_STAGE_ORDER = ["plan", "solicitation", "award", "registered_contract", "payments"];
const LIFECYCLE_STATUSES = ["observed", "not_observed", "discrepancy"];

/** True when a stored value is a well-formed five-stage list. */
function isStoredLifecycleStageList(value) {
  return Array.isArray(value)
    && value.length === LIFECYCLE_STAGE_ORDER.length
    && value.every((entry, index) => entry?.stage === LIFECYCLE_STAGE_ORDER[index]
      && LIFECYCLE_STATUSES.includes(entry.status));
}

export const NOTICE_SUBJECT_BUCKET_COUNT = 64;
export const NOTICE_SUBJECT_BUCKET_SCHEMA = "cityscroll.notice_procurement_subjects_bucket.v1";

// FNV-1a over the notice id. A notice reader loads one small bucket instead of
// parsing the whole notice-to-contract lookup.
function noticeIdBucket(noticeId) {
  let hash = 2166136261;
  const id = String(noticeId ?? "");
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % NOTICE_SUBJECT_BUCKET_COUNT).toString(16).padStart(2, "0");
}

export function noticeSubjectBucketPath(noticeId) {
  return `notice_procurement_subjects/bucket-${noticeIdBucket(noticeId)}.json`;
}

/** The accepted contracts for one notice, from its bucket. Empty on any failure. */
export async function readNoticeProcurementSubjects(fetchJson, noticeId) {
  try {
    const bucket = await fetchJson(`/data/${noticeSubjectBucketPath(noticeId)}`);
    const subjects = bucket?.schema === NOTICE_SUBJECT_BUCKET_SCHEMA ? bucket.by_notice?.[noticeId] : null;
    return Array.isArray(subjects) ? subjects : [];
  } catch {
    return [];
  }
}

/** The additive spine fields of one stored detail entry, or null when it carries none. */
export function lifecycleSpineFromDetail(detail) {
  if (!isStoredLifecycleStageList(detail?.lifecycle_stages)) return null;
  return {
    lifecycle_stages: detail.lifecycle_stages,
    value_delta: detail.value_delta ?? null,
    related_counts: detail.related_counts ?? null,
    // Additive: an older shard predates the signals and simply omits them.
    ...(isContractSignalList(detail.contract_signals) ? { contract_signals: detail.contract_signals } : {}),
  };
}

/**
 * @param {(path: string) => Promise<object>} fetchJson resolves a `/data/…` path
 * @param {string} procurementId exact canonical procurement id
 * @returns the spine fields, or null when the id has no published detail or the read fails
 */
export async function readProcurementLifecycleSpine(fetchJson, procurementId) {
  const id = String(procurementId ?? "").trim();
  if (!id.startsWith("procurement:") || typeof fetchJson !== "function") return null;
  try {
    const basePath = `/data/${PROCUREMENT_BROWSE_CAPABILITY_INDEX_PATH}`;
    const manifest = await fetchJson(basePath);
    if (manifest?.schema !== PROCUREMENT_BROWSE_CAPABILITY_INDEX_SCHEMA) return null;
    const base = basePath.slice(0, basePath.lastIndexOf("/") + 1);
    const descriptors = manifest.detail_shards || [];
    const candidates = procurementBrowseCapabilityDetailShardCandidates(manifest, id);
    // A locale-sensitive range edge can put an id one shard to either side.
    const order = [...new Set(candidates.flatMap((index) => [index, index - 1, index + 1]))]
      .filter((index) => descriptors[index]);
    for (const index of order) {
      const shard = await fetchJson(`${base}${descriptors[index].path}`);
      if (shard?.schema !== PROCUREMENT_BROWSE_CAPABILITY_DETAIL_SHARD_SCHEMA || !Array.isArray(shard.entries)) continue;
      const detail = shard.entries.find((entry) => entry?.procurement_id === id);
      if (detail) return lifecycleSpineFromDetail(detail);
    }
    return null;
  } catch {
    return null;
  }
}
