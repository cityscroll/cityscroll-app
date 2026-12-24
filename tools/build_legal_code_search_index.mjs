#!/usr/bin/env node

/**
 * Pack the Administrative Code search projection for publication to D1.
 *
 * tools/build_admin_code.mjs writes the projection. It is published to the data
 * store and not committed, so this tool reads the release production serves and
 * records that release's id and the SHA-256 of the bytes it read. It writes the
 * same compressed, receipted shard format as the other search families. Run it
 * after each Administrative Code release is published; with no new release it
 * rewrites the same files.
 *
 * Usage:
 *   node tools/build_legal_code_search_index.mjs           read the served release and pack it
 *   node tools/build_legal_code_search_index.mjs --check   verify the committed shard, offline
 */

import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildKeywordSearchIndexShardArtifacts,
  readKeywordSearchIndexFromShards,
  writeKeywordSearchIndexShardArtifacts,
} from "../site/keyword_search_index_shards.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://cityscroll.org";
const DATASET_ID = "legal-code";
const SERVED_PATH = "/data/legal_code/search.json";
const SHA256_RE = /^[a-f0-9]{64}$/;
const RELEASE_ID_RE = /^\d{8}T\d{6}Z-[a-f0-9]{12}$/;

export const LEGAL_CODE_FAMILY = "legal_code";
export const LEGAL_CODE_SHARD_DIR = "worker/src/data/legal_code_search_index_shards";

/** Read the served projection, refusing bytes that no published release owns. */
export async function readServedLegalCodeProjection({ fetchImpl = globalThis.fetch, origin = ORIGIN } = {}) {
  const response = await fetchImpl(`${origin}${SERVED_PATH}`, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200) throw new Error(`legal code search index: served projection returned ${response.status}`);
  const [datasetId, releaseId] = String(response.headers.get("x-cityscroll-data-release") || "").split("@");
  if (datasetId !== DATASET_ID || !RELEASE_ID_RE.test(releaseId || "")) {
    throw new Error("legal code search index: the served projection names no published release");
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (String(response.headers.get("etag") || "").replace(/^W\//, "").replaceAll('"', "") !== sha256) {
    throw new Error("legal code search index: the served bytes do not match their digest");
  }
  return { projection: JSON.parse(bytes.toString("utf8")), release: { dataset_id: datasetId, release_id: releaseId, sha256 } };
}

/** The search index for one published Administrative Code projection. */
export function legalCodeSearchIndex({ projection, release }) {
  const documents = projection?.documents;
  if (projection?.schema !== "cityscroll.legal_code_search_index.v1" || !Array.isArray(documents) || !documents.length) {
    throw new Error("legal code search index: the projection is empty or has the wrong schema");
  }
  if (projection.indexed_count !== documents.length) {
    throw new Error("legal code search index: the projection's count does not match its documents");
  }
  if (new Set(documents.map((document) => document.object_ref)).size !== documents.length) {
    throw new Error("legal code search index: a provision appears twice");
  }
  return {
    schema: "cityscroll.keyword_search_index.v1",
    generated_at: projection.generated_at,
    match_mode: "keyword",
    families: {
      [LEGAL_CODE_FAMILY]: {
        source: "American Legal Publishing current NYC Administrative Code",
        as_of: projection.source_observation.observed_at,
        source_row_count: documents.length,
        indexed_count: documents.length,
        coverage: [],
        documents,
      },
    },
    build_receipt: { source_release: release },
    coherence_receipt: null,
  };
}

/** Verify the committed shard's receipts and the release it names. */
export function readCommittedLegalCodeIndex(shardDir = resolve(ROOT, LEGAL_CODE_SHARD_DIR)) {
  const index = readKeywordSearchIndexFromShards(shardDir);
  const release = index.build_receipt?.source_release;
  if (release?.dataset_id !== DATASET_ID || !RELEASE_ID_RE.test(release.release_id) || !SHA256_RE.test(release.sha256)) {
    throw new Error("legal code search index: the committed shard names no published release");
  }
  return index;
}

async function main(argv) {
  if (!argv.includes("--check")) {
    const index = legalCodeSearchIndex(await readServedLegalCodeProjection());
    writeKeywordSearchIndexShardArtifacts(buildKeywordSearchIndexShardArtifacts(index), resolve(ROOT, LEGAL_CODE_SHARD_DIR));
  }
  const index = readCommittedLegalCodeIndex();
  const { release_id: releaseId } = index.build_receipt.source_release;
  console.log(`legal code search index: ${index.families[LEGAL_CODE_FAMILY].indexed_count} provisions from release ${releaseId}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  });
}
