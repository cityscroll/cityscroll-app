/**
 * Build-time coherence between the served procurement detail model and the
 * keyword-index family that advertises those objects.
 *
 * Search may not advertise a canonical procurement the detail-read artifact
 * cannot serve. A legitimately suppressed object stays out of the index and is
 * recorded in coverage, never present-in-index-but-absent-in-served.
 */

import { createHash } from "node:crypto";

export const PROCUREMENT_INDEX_COHERENCE_SCHEMA = "cityscroll.procurement_index_coherence.v1";
export const SOURCE_MODEL_FINGERPRINT_VERSION = "cityscroll.procurement_source_model.v2";
export const SOURCE_COHORT_SCHEMA = "cityscroll.procurement_source_cohort.v1";
export const SPINE_SOURCE_PATH = "site/data/procurement_spine_sources.json";
export const AWARDS_SOURCE_PATH = "site/data/ocp_awards_warehouse_lookup.json";
export const MTA_SOURCE_PATH = "site/data/mta_procurement_sources.json";
export const READ_MODEL_PATH = "site/data/shared_procurement_read_model.json";
export const KEYWORD_INDEX_PATH = "worker/src/data/keyword_search_index_shards/manifest.json";

const SOURCE_COHORT_ROLES = Object.freeze([
  { role: "spine", path: SPINE_SOURCE_PATH },
  { role: "awards", path: AWARDS_SOURCE_PATH },
  { role: "mta", path: MTA_SOURCE_PATH },
]);

export function sha256Bytes(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sha256Text(value) {
  return sha256Bytes(String(value ?? ""));
}

export function sourceModelFingerprint({ spineBytes, awardsBytes, mtaBytes }) {
  if (spineBytes == null || awardsBytes == null) return null;
  const sourceHashes = [
    SOURCE_MODEL_FINGERPRINT_VERSION,
    sha256Bytes(spineBytes),
    sha256Bytes(awardsBytes),
  ];
  if (mtaBytes != null) sourceHashes.push(sha256Bytes(mtaBytes));
  return sha256Text(sourceHashes.join("\n"));
}

function sha256Hex(value) {
  return /^[a-f0-9]{64}$/.test(String(value || ""));
}

/**
 * The source identity sealed beside a model: the digests of the spine, awards,
 * and MTA bytes that were hashed, plus the fingerprint recomputed from those
 * digests. Callers verify by recomputing. The stored fingerprint is not evidence
 * on its own.
 */
export function sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes } = {}) {
  if (spineBytes == null || awardsBytes == null || mtaBytes == null) return null;
  const sources = [
    { role: "spine", path: SPINE_SOURCE_PATH, sha256: sha256Bytes(spineBytes), bytes: spineBytes.byteLength },
    { role: "awards", path: AWARDS_SOURCE_PATH, sha256: sha256Bytes(awardsBytes), bytes: awardsBytes.byteLength },
    { role: "mta", path: MTA_SOURCE_PATH, sha256: sha256Bytes(mtaBytes), bytes: mtaBytes.byteLength },
  ];
  return {
    schema: SOURCE_COHORT_SCHEMA,
    version: SOURCE_MODEL_FINGERPRINT_VERSION,
    sources,
    source_model_fingerprint: sha256Text([
      SOURCE_MODEL_FINGERPRINT_VERSION,
      ...sources.map((source) => source.sha256),
    ].join("\n")),
  };
}

/**
 * Recompute the source fingerprint from a sealed cohort's digests.
 * Returns null when the cohort is absent or not the three-source contract.
 * Does not read `source_model_fingerprint`.
 */
export function fingerprintFromSourceCohort(cohort) {
  if (!cohort || cohort.schema !== SOURCE_COHORT_SCHEMA || cohort.version !== SOURCE_MODEL_FINGERPRINT_VERSION) {
    return null;
  }
  if (!Array.isArray(cohort.sources) || cohort.sources.length !== SOURCE_COHORT_ROLES.length) return null;
  const digests = [];
  for (let index = 0; index < SOURCE_COHORT_ROLES.length; index += 1) {
    const expected = SOURCE_COHORT_ROLES[index];
    const source = cohort.sources[index];
    if (source?.role !== expected.role || source?.path !== expected.path) return null;
    if (!sha256Hex(source.sha256) || !Number.isInteger(source.bytes) || source.bytes < 0) return null;
    digests.push(source.sha256);
  }
  return sha256Text([SOURCE_MODEL_FINGERPRINT_VERSION, ...digests].join("\n"));
}

export function servedProcurementIds(readModel) {
  const rows = Array.isArray(readModel?.rows) ? readModel.rows : [];
  return [...new Set(rows.map((row) => String(row?.procurement_id || "").trim()).filter(Boolean))].sort();
}

export function advertisedProcurementRefs(keywordIndex) {
  const documents = keywordIndex?.families?.procurements?.documents;
  if (!Array.isArray(documents)) return [];
  return [...new Set(documents.map((document) => String(document?.object_ref || "").trim()).filter(Boolean))].sort();
}

export function selectedRowCountFromModel(readModel) {
  const publication = readModel?.publication?.selected_rows;
  if (Number.isInteger(publication)) return publication;
  const observations = readModel?.counts?.source_observations;
  if (Number.isInteger(observations)) return observations;
  const gate = readModel?.identity_gate?.selected_source_rows;
  if (Number.isInteger(gate)) return gate;
  return null;
}

export function procurementArtifactHashes({
  readModel,
  advertisedRefs,
  selectedRowCount = selectedRowCountFromModel(readModel),
} = {}) {
  const servedIds = servedProcurementIds(readModel);
  const advertised = [...new Set((advertisedRefs || []).map((value) => String(value || "").trim()).filter(Boolean))].sort();
  return {
    shared_procurement_read_model: sha256Text(JSON.stringify({
      schema: readModel?.schema || null,
      generated_at: readModel?.generated_at || null,
      selected_row_count: selectedRowCount,
      procurement_ids: servedIds,
    })),
    keyword_search_procurements: sha256Text(JSON.stringify(advertised)),
  };
}

export function buildCoherenceReceipt({
  sourceModelFingerprint: fingerprint,
  generatedAt,
  selectedRowCount,
  artifactHashes,
} = {}) {
  return {
    schema: PROCUREMENT_INDEX_COHERENCE_SCHEMA,
    source_model_fingerprint: fingerprint || null,
    generated_at: generatedAt || null,
    selected_row_count: Number.isInteger(selectedRowCount) ? selectedRowCount : null,
    artifact_hashes: {
      shared_procurement_read_model: artifactHashes?.shared_procurement_read_model || null,
      keyword_search_procurements: artifactHashes?.keyword_search_procurements || null,
    },
  };
}

export function attachCoherenceReceipt(readModel, {
  sourceModelFingerprint: fingerprint,
  advertisedRefs,
  selectedRowCount = selectedRowCountFromModel(readModel),
  generatedAt = readModel?.generated_at || null,
} = {}) {
  const { coherence_receipt: _ignored, ...body } = readModel && typeof readModel === "object" ? readModel : {};
  const receipt = buildCoherenceReceipt({
    sourceModelFingerprint: fingerprint,
    generatedAt,
    selectedRowCount,
    artifactHashes: procurementArtifactHashes({
      readModel: body,
      advertisedRefs,
      selectedRowCount,
    }),
  });
  return { ...body, coherence_receipt: receipt };
}

function finding(code, message, extra = {}) {
  return { code, message, ...extra };
}

function receiptsEqual(left, right) {
  return JSON.stringify(left || null) === JSON.stringify(right || null);
}

export function checkProcurementIndexCoherence({
  readModel,
  keywordIndex,
  spineBytes,
  awardsBytes,
  mtaBytes,
  sourceCohort = null,
  hydratedGroup = null,
  hydrationDigest = null,
} = {}) {
  const advertised = advertisedProcurementRefs(keywordIndex);
  const served = servedProcurementIds(readModel);
  const servedSet = new Set(served);
  const indexOnly = advertised.filter((id) => !servedSet.has(id));
  const selectedRowCount = selectedRowCountFromModel(readModel);
  const expectedHashes = procurementArtifactHashes({
    readModel,
    advertisedRefs: advertised,
    selectedRowCount,
  });
  const hydrated = hydratedGroup != null;
  const cohort = sourceCohort || readModel?.source_cohort || null;
  const cohortFingerprint = fingerprintFromSourceCohort(cohort);
  let sourceFingerprint = null;
  let checkSource = false;
  if (hydrated && cohortFingerprint) {
    checkSource = true;
    sourceFingerprint = cohortFingerprint;
  } else if (!hydrated && spineBytes != null && awardsBytes != null) {
    checkSource = true;
    sourceFingerprint = sourceModelFingerprint({ spineBytes, awardsBytes, mtaBytes });
  } else {
    sourceFingerprint = readModel?.coherence_receipt?.source_model_fingerprint
      || keywordIndex?.coherence_receipt?.source_model_fingerprint
      || null;
  }
  const expectedReceipt = buildCoherenceReceipt({
    sourceModelFingerprint: sourceFingerprint,
    generatedAt: readModel?.generated_at || null,
    selectedRowCount,
    artifactHashes: expectedHashes,
  });

  const findings = [];
  if (!readModel?.coherence_receipt) {
    findings.push(finding("missing_receipt", "served procurement model is missing coherence_receipt"));
  }
  if (!keywordIndex?.coherence_receipt) {
    findings.push(finding("missing_receipt", "keyword search index is missing coherence_receipt"));
  }
  if (readModel?.coherence_receipt && keywordIndex?.coherence_receipt
    && !receiptsEqual(readModel.coherence_receipt, keywordIndex.coherence_receipt)) {
    findings.push(finding(
      "receipt_mismatch",
      "served procurement model and keyword index coherence receipts disagree",
    ));
  }

  const actualReceipt = readModel?.coherence_receipt || keywordIndex?.coherence_receipt || null;
  if (actualReceipt) {
    if (actualReceipt.schema !== PROCUREMENT_INDEX_COHERENCE_SCHEMA) {
      findings.push(finding(
        "receipt_schema",
        `coherence receipt schema must be ${PROCUREMENT_INDEX_COHERENCE_SCHEMA}`,
        { actual: actualReceipt.schema || null },
      ));
    }
    if (actualReceipt.generated_at !== expectedReceipt.generated_at) {
      findings.push(finding(
        "generated_at_mismatch",
        "coherence receipt generated_at must match the served procurement model",
        { expected: expectedReceipt.generated_at, actual: actualReceipt.generated_at || null },
      ));
    }
    if (actualReceipt.selected_row_count !== expectedReceipt.selected_row_count) {
      findings.push(finding(
        "selected_row_count_mismatch",
        "coherence receipt selected_row_count must match the served procurement selection",
        { expected: expectedReceipt.selected_row_count, actual: actualReceipt.selected_row_count ?? null },
      ));
    }
    if (actualReceipt.artifact_hashes?.shared_procurement_read_model
      !== expectedReceipt.artifact_hashes.shared_procurement_read_model) {
      findings.push(finding(
        "artifact_hash_mismatch",
        "coherence receipt hash for the served procurement model does not match the detail-read artifact",
      ));
    }
    if (actualReceipt.artifact_hashes?.keyword_search_procurements
      !== expectedReceipt.artifact_hashes.keyword_search_procurements) {
      findings.push(finding(
        "artifact_hash_mismatch",
        "coherence receipt hash for advertised procurements does not match the keyword index family",
      ));
    }
    if (checkSource && actualReceipt.source_model_fingerprint !== expectedReceipt.source_model_fingerprint) {
      findings.push(finding(
        "source_fingerprint_mismatch",
        hydrated
          ? "coherence receipt source-model fingerprint does not match the sealed source cohort"
          : "coherence receipt source-model fingerprint does not match the procurement source artifacts",
      ));
    }
  }

  if (hydrated) {
    if (hydrationDigest && hydrationDigest.expected !== hydrationDigest.actual) {
      findings.push(finding(
        "stale_input_digest",
        "hydrated procurement files no longer match the input digest for this group",
        { expected: hydrationDigest.expected || null, actual: hydrationDigest.actual || null },
      ));
    }
    if (hydratedGroup.expectedGroupId && hydratedGroup.groupId !== hydratedGroup.expectedGroupId) {
      findings.push(finding(
        "wrong_group",
        "hydrated procurement input is not the pinned group",
        { expected: hydratedGroup.expectedGroupId, actual: hydratedGroup.groupId || null },
      ));
    }
    if (!cohortFingerprint) {
      findings.push(finding(
        "missing_source_provenance",
        "hydrated procurement group has no sealed spine, awards, and MTA source cohort",
      ));
    } else if (cohort.source_model_fingerprint !== cohortFingerprint) {
      findings.push(finding(
        "changed_provenance",
        "sealed source cohort fingerprint does not recompute from its digests",
      ));
    }
    if (cohortFingerprint && spineBytes != null && awardsBytes != null && mtaBytes != null) {
      const fromBytes = sourceModelFingerprint({ spineBytes, awardsBytes, mtaBytes });
      if (fromBytes !== cohortFingerprint) {
        findings.push(finding(
          "source_fingerprint_mismatch",
          "source bytes do not match the sealed cohort for this procurement group",
        ));
      }
    }
  } else if (checkSource && cohort) {
    if (!cohortFingerprint || cohort.source_model_fingerprint !== cohortFingerprint
      || cohortFingerprint !== sourceFingerprint) {
      findings.push(finding(
        "changed_provenance",
        "sealed source cohort does not match the procurement source artifacts",
      ));
    }
  }

  if (indexOnly.length) {
    findings.push(finding(
      "index_only_advertised",
      `keyword index advertises ${indexOnly.length} procurement object(s) absent from the served detail model`,
      { object_refs: indexOnly },
    ));
  }

  return {
    ok: findings.length === 0,
    findings,
    advertised_count: advertised.length,
    served_count: served.length,
    index_only: indexOnly,
    receipt: expectedReceipt,
  };
}

export function formatCoherenceFindings(findings = []) {
  const lines = [`procurement index coherence: ${findings.length} finding(s)`];
  for (const item of findings) {
    lines.push(`  ${item.code}: ${item.message}`);
    if (Array.isArray(item.object_refs) && item.object_refs.length) {
      for (const ref of item.object_refs.slice(0, 20)) lines.push(`    ${ref}`);
      if (item.object_refs.length > 20) lines.push(`    … ${item.object_refs.length - 20} more`);
    }
  }
  return lines.join("\n");
}

export function attachKeywordCoherenceReceipt({ readModel, keywordIndex }) {
  const advertisedRefs = advertisedProcurementRefs(keywordIndex);
  const selectedRowCount = selectedRowCountFromModel(readModel);
  const receipt = readModel?.coherence_receipt || buildCoherenceReceipt({
    sourceModelFingerprint: null,
    generatedAt: readModel?.generated_at || null,
    selectedRowCount,
    artifactHashes: procurementArtifactHashes({
      readModel,
      advertisedRefs,
      selectedRowCount,
    }),
  });
  const { coherence_receipt: _ignored, ...body } = keywordIndex && typeof keywordIndex === "object"
    ? keywordIndex
    : {};
  return { ...body, coherence_receipt: receipt };
}
