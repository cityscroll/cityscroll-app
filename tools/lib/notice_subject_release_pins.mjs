// Notice-subject buckets are derived from a hydrated procurement group. This
// module only reads that group. It must not import the procurement builder:
// the builder pulls generated checkout data that a sparse audit does not have.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  NOTICE_SUBJECT_BUCKET_COUNT,
  NOTICE_SUBJECT_BUCKET_SCHEMA,
  noticeSubjectBucketPath,
} from "../../capabilities/procurement_lifecycle_spine_read.mjs";
import {
  buildSharedProcurementReadModelShardArtifacts,
  combineSharedProcurementReadModel,
} from "../../site/procurement_read_model_shards.mjs";
import { sha256Bytes } from "./procurement_index_coherence.mjs";
import { readHydratedInput } from "./procurement_release_input.mjs";

export function noticeSubjectBucketDocuments(model) {
  const lookup = buildSharedProcurementReadModelShardArtifacts(model).noticeSubjects;
  const buckets = new Map();
  for (const [noticeId, subjects] of Object.entries(lookup.by_notice || {})) {
    const path = noticeSubjectBucketPath(noticeId);
    if (!buckets.has(path)) buckets.set(path, {});
    buckets.get(path)[noticeId] = subjects.map((subject) => ({
      procurement_id: subject.procurement_id,
      href: subject.href,
    }));
  }
  const documents = [];
  for (let index = 0; index < NOTICE_SUBJECT_BUCKET_COUNT; index += 1) {
    const name = `bucket-${index.toString(16).padStart(2, "0")}.json`;
    const byNotice = buckets.get(`notice_procurement_subjects/${name}`) || {};
    documents.push({
      path: `site/data/notice_procurement_subjects/${name}`,
      body: `${JSON.stringify({
        schema: NOTICE_SUBJECT_BUCKET_SCHEMA,
        version: 1,
        generated_at: lookup.generated_at,
        source_model_fingerprint: lookup.source_model_fingerprint,
        by_notice: byNotice,
      })}\n`,
    });
  }
  return documents;
}

function loadHydratedModel(rootDir) {
  const manifest = JSON.parse(readFileSync(join(rootDir, "site/data/shared_procurement_read_model.json"), "utf8"));
  const shards = (manifest.shards || []).map((descriptor) => JSON.parse(
    readFileSync(join(rootDir, "site/data", descriptor.path), "utf8"),
  ));
  return combineSharedProcurementReadModel(manifest, shards);
}

// The pin row of the buckets a tree's procurement model derives. A producer
// tree holds the sealed model without a hydration receipt, so this reads the
// model alone. The row is written only beside a release that holds these bytes.
export function noticeSubjectBucketPinFiles(rootDir) {
  const files = [];
  for (const document of noticeSubjectBucketDocuments(loadHydratedModel(rootDir))) {
    const body = Buffer.from(document.body);
    files.push({ path: document.path, sha256: sha256Bytes(body), bytes: body.byteLength });
  }
  if (files.length !== NOTICE_SUBJECT_BUCKET_COUNT) {
    throw new Error("notice-subject derivation did not cover every bucket");
  }
  return files;
}

export function derivedReleasePinDigests(rootDir) {
  if (!readHydratedInput(rootDir)) {
    throw new Error("notice-subject buckets are authenticated from a hydrated procurement group");
  }
  const digests = new Map();
  for (const document of noticeSubjectBucketDocuments(loadHydratedModel(rootDir))) {
    digests.set(document.path, createHash("sha256").update(document.body).digest("hex"));
  }
  if (digests.size !== NOTICE_SUBJECT_BUCKET_COUNT) {
    throw new Error("notice-subject derivation did not cover every bucket");
  }
  return digests;
}
