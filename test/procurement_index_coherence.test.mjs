import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import {
  buildSharedProcurementReadModelShardArtifacts,
  combineSharedProcurementReadModel,
} from "../site/procurement_read_model_shards.mjs";
import { buildProcurementArtifacts } from "../tools/build_shared_procurement_read_model.mjs";
import { readSharedProcurementReadModel } from "../tools/lib/procurement_read_model_io.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  PROCUREMENT_INDEX_COHERENCE_SCHEMA,
  SPINE_SOURCE_PATH,
  advertisedProcurementRefs,
  attachCoherenceReceipt,
  attachKeywordCoherenceReceipt,
  checkProcurementIndexCoherence,
  fingerprintFromSourceCohort,
  sourceCohortFromBytes,
  sourceModelFingerprint,
} from "../tools/lib/procurement_index_coherence.mjs";
import {
  INPUT_RECEIPT_PATH,
  INPUT_RECEIPT_SCHEMA,
  assertProcurementSourceCohort,
  inspectHydratedInput,
  treeInputDigest,
} from "../tools/lib/procurement_release_input.mjs";
import { readKeywordSearchIndexFromShards } from "../site/keyword_search_index_shards.mjs";

const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/procurement_index_coherence/index_only_object.json", import.meta.url),
  "utf8",
));
const checker = fileURLToPath(new URL("../tools/check_procurement_index_coherence.mjs", import.meta.url));

function keywordIndexFromDocuments(documents, receiptHost = null) {
  const index = {
    schema: "cityscroll.keyword_search_index.v1",
    generated_at: fixture.read_model.generated_at,
    families: {
      procurements: {
        source: "PASSPort, Checkbook NYC, and City Record procurement observations",
        documents,
        coverage: [{ state: "matched", indexed_count: documents.length }],
      },
    },
  };
  return receiptHost ? attachKeywordCoherenceReceipt({ readModel: receiptHost, keywordIndex: index }) : index;
}

function coherentPair({ extraRows = [], extraDocuments = [], fingerprint = "fp-coherent" } = {}) {
  const readModel = attachCoherenceReceipt({
    ...fixture.read_model,
    rows: [...fixture.read_model.rows, ...extraRows],
  }, {
    sourceModelFingerprint: fingerprint,
    advertisedRefs: [
      ...fixture.keyword_documents.map((document) => document.object_ref),
      ...extraDocuments.map((document) => document.object_ref),
    ],
    selectedRowCount: fixture.read_model.publication.selected_rows,
  });
  const keywordIndex = keywordIndexFromDocuments(
    [...fixture.keyword_documents, ...extraDocuments],
    readModel,
  );
  return { readModel, keywordIndex };
}

test("coherent served model and keyword family pass the build check", () => {
  const { readModel, keywordIndex } = coherentPair();
  const result = checkProcurementIndexCoherence({ readModel, keywordIndex });
  assert.equal(result.ok, true, format(result));
  assert.equal(readModel.coherence_receipt.schema, PROCUREMENT_INDEX_COHERENCE_SCHEMA);
  assert.equal(keywordIndex.coherence_receipt.source_model_fingerprint, "fp-coherent");
  assert.equal(keywordIndex.coherence_receipt.generated_at, fixture.read_model.generated_at);
  assert.equal(keywordIndex.coherence_receipt.selected_row_count, 1);
  assert.ok(keywordIndex.coherence_receipt.artifact_hashes.shared_procurement_read_model);
  assert.ok(keywordIndex.coherence_receipt.artifact_hashes.keyword_search_procurements);
  assert.deepEqual(readModel.coherence_receipt, keywordIndex.coherence_receipt);
});

test("an index-only advertised object fails the build check", () => {
  const { readModel } = coherentPair();
  const keywordIndex = keywordIndexFromDocuments(
    [...fixture.keyword_documents, fixture.index_only_document],
    readModel,
  );
  const result = checkProcurementIndexCoherence({ readModel, keywordIndex });
  assert.equal(result.ok, false);
  assert.ok(result.index_only.includes("procurement:contract:CT-ABSENT"));
  assert.ok(result.findings.some((item) => item.code === "index_only_advertised"));
  assert.ok(result.findings.some((item) => item.code === "artifact_hash_mismatch"));
});

test("a suppressed served object may be absent from the index", () => {
  const { readModel, keywordIndex } = coherentPair({ extraRows: [fixture.suppressed_row] });
  const result = checkProcurementIndexCoherence({ readModel, keywordIndex });
  assert.equal(result.ok, true, format(result));
  assert.equal(result.served_count, 2);
  assert.equal(result.advertised_count, 1);
  assert.deepEqual(result.index_only, []);
});

test("the committed procurement model and keyword index stay coherent", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const modelUrl = new URL("../site/data/shared_procurement_read_model.json", import.meta.url);
  const rawModel = JSON.parse(readFileSync(modelUrl, "utf8"));
  const readModel = readSharedProcurementReadModel(modelUrl);
  const keywordIndex = readKeywordSearchIndexFromShards(new URL(
    "../worker/src/data/keyword_search_index_shards/manifest.json",
    import.meta.url,
  ));
  const hydration = inspectHydratedInput(root);
  const sourceCohort = rawModel.source_cohort || null;
  let result;
  if (hydration.state === "absent") {
    const spineBytes = readFileSync(new URL(`../${SPINE_SOURCE_PATH}`, import.meta.url));
    const awardsBytes = readFileSync(new URL(`../${AWARDS_SOURCE_PATH}`, import.meta.url));
    const mtaBytes = readFileSync(new URL(`../${MTA_SOURCE_PATH}`, import.meta.url));
    result = checkProcurementIndexCoherence({
      readModel,
      keywordIndex,
      spineBytes,
      awardsBytes,
      mtaBytes,
      sourceCohort,
    });
    assert.equal(result.ok, true, format(result));
    assert.equal(
      readModel.coherence_receipt.source_model_fingerprint,
      sourceModelFingerprint({ spineBytes, awardsBytes, mtaBytes }),
    );
    if (sourceCohort) {
      assert.equal(
        fingerprintFromSourceCohort(sourceCohort),
        sourceModelFingerprint({ spineBytes, awardsBytes, mtaBytes }),
      );
    }
  } else {
    const groupId = hydration.receipt?.group_id || null;
    result = checkProcurementIndexCoherence({
      readModel,
      keywordIndex,
      sourceCohort,
      hydratedGroup: { groupId, expectedGroupId: groupId },
      hydrationDigest: {
        expected: hydration.receipt?.input_digest || null,
        actual: hydration.actualDigest || null,
      },
    });
    assert.equal(result.ok, true, format(result));
    assert.equal(
      readModel.coherence_receipt.source_model_fingerprint,
      fingerprintFromSourceCohort(sourceCohort),
    );
  }
  assert.equal(readModel.coherence_receipt.schema, PROCUREMENT_INDEX_COHERENCE_SCHEMA);
  assert.deepEqual(readModel.coherence_receipt, keywordIndex.coherence_receipt);
  assert.equal(
    advertisedProcurementRefs(keywordIndex).length,
    buildProcurementSearchDocuments(readModel).documents.length,
  );
});

test("the procurement builder stamps a coherence receipt from source bytes", () => {
  const { model } = buildProcurementArtifacts({
    generated_at: "2026-08-18T04:05:51.552Z",
    rows: { checkbook_contracts: [], passport_contracts: [] },
  }, { rows: [] }, {
    spineBytes: Buffer.from("spine-source"),
    awardsBytes: Buffer.from("awards-source"),
  });
  assert.equal(model.coherence_receipt.schema, PROCUREMENT_INDEX_COHERENCE_SCHEMA);
  assert.equal(
    model.coherence_receipt.source_model_fingerprint,
    sourceModelFingerprint({
      spineBytes: Buffer.from("spine-source"),
      awardsBytes: Buffer.from("awards-source"),
    }),
  );
  assert.equal(model.coherence_receipt.generated_at, "2026-08-18T04:05:51.552Z");
  assert.equal(model.coherence_receipt.selected_row_count, 0);
  assert.ok(model.coherence_receipt.artifact_hashes.shared_procurement_read_model);
  assert.ok(model.coherence_receipt.artifact_hashes.keyword_search_procurements);
  assert.equal(model.source_cohort, undefined);
});

test("the procurement builder seals the spine, awards, and MTA digests it hashed", () => {
  const spineBytes = Buffer.from("spine-source");
  const awardsBytes = Buffer.from("awards-source");
  const mtaBytes = Buffer.from("mta-source");
  const { model } = buildProcurementArtifacts({
    generated_at: "2026-08-18T04:05:51.552Z",
    rows: { checkbook_contracts: [], passport_contracts: [] },
  }, { rows: [] }, { spineBytes, awardsBytes, mtaBytes });
  const cohort = sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes });
  assert.deepEqual(model.source_cohort, cohort);
  assert.equal(model.coherence_receipt.source_model_fingerprint, fingerprintFromSourceCohort(model.source_cohort));
  assert.equal("source_cohort" in model.coherence_receipt, false);
});

test("the deploy check CLI fails on an index-only fixture", () => {
  const { readModel } = coherentPair();
  const keywordIndex = keywordIndexFromDocuments(
    [...fixture.keyword_documents, fixture.index_only_document],
    readModel,
  );
  const root = mkdtempSync(join(tmpdir(), "procurement-index-coherence-"));
  try {
    const modelPath = join(root, "read-model.json");
    const indexPath = join(root, "keyword-index.json");
    writeFileSync(modelPath, JSON.stringify(readModel));
    writeFileSync(indexPath, JSON.stringify(keywordIndex));
    const result = spawnSync(process.execPath, [
      checker,
      "--read-model", modelPath,
      "--keyword-index", indexPath,
      "--skip-source-fingerprint",
    ], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /index_only_advertised/);
    assert.match(result.stderr, /procurement:contract:CT-ABSENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const cohortCases = JSON.parse(readFileSync(
  new URL("./fixtures/procurement_index_coherence/source_cohort_cases.json", import.meta.url),
  "utf8",
));

const checkoutBytes = {
  spineBytes: Buffer.from("checkout-spine"),
  awardsBytes: Buffer.from("checkout-awards"),
  mtaBytes: Buffer.from("checkout-mta"),
};
const otherVintageBytes = {
  spineBytes: Buffer.from("other-vintage-spine"),
  awardsBytes: Buffer.from("other-vintage-awards"),
  mtaBytes: Buffer.from("other-vintage-mta"),
};

function sealedModel(bytes, { fingerprint = null } = {}) {
  const cohort = sourceCohortFromBytes(bytes);
  const pair = coherentPair({ fingerprint: fingerprint || cohort.source_model_fingerprint });
  return {
    cohort,
    readModel: { ...pair.readModel, source_cohort: cohort },
    keywordIndex: pair.keywordIndex,
  };
}

function findingCodes(result) {
  return result.findings.map((item) => item.code);
}

function cohortCase(id) {
  const entry = cohortCases.cases.find((item) => item.id === id);
  assert.ok(entry, `fixture is missing ${id}`);
  return entry;
}

test("source cohort regressions cover every fixture case", () => {
  const covered = new Set([
    "checkout_bytes_match_receipt",
    "checkout_sealed_cohort_matches_bytes",
    "hydrated_cohort_recomputes_without_checkout_bytes",
    "hydrated_bytes_from_another_vintage",
    "stale_input_digest",
    "wrong_group",
    "tampered_model",
    "tampered_index",
    "changed_provenance",
    "stored_fingerprint_is_not_evidence",
    "missing_source_provenance",
  ]);
  assert.deepEqual(cohortCases.cases.map((item) => item.id).sort(), [...covered].sort());
});

test("checkout bytes match a receipt that has no sealed cohort", () => {
  const entry = cohortCase("checkout_bytes_match_receipt");
  const fingerprint = sourceModelFingerprint(checkoutBytes);
  const { readModel, keywordIndex } = coherentPair({ fingerprint });
  const result = checkProcurementIndexCoherence({ readModel, keywordIndex, ...checkoutBytes });
  assert.equal(entry.expect, "pass");
  assert.equal(result.ok, true, format(result));
});

test("a sealed checkout cohort has to recompute to the same bytes", () => {
  const entry = cohortCase("checkout_sealed_cohort_matches_bytes");
  const { readModel, keywordIndex, cohort } = sealedModel(checkoutBytes);
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: cohort,
    ...checkoutBytes,
  });
  assert.equal(entry.expect, "pass");
  assert.equal(result.ok, true, format(result));
  const artifacts = buildSharedProcurementReadModelShardArtifacts(readModel);
  const combined = combineSharedProcurementReadModel(artifacts.manifest, artifacts.shards);
  assert.equal(combined.source_cohort, undefined);
  assert.equal(fingerprintFromSourceCohort(artifacts.manifest.source_cohort), cohort.source_model_fingerprint);
  const fromManifest = checkProcurementIndexCoherence({
    readModel: combined,
    keywordIndex,
    sourceCohort: artifacts.manifest.source_cohort,
    ...checkoutBytes,
  });
  assert.equal(fromManifest.ok, true, format(fromManifest));
});

test("a hydrated cohort recomputes without the checkout vintage", () => {
  const entry = cohortCase("hydrated_cohort_recomputes_without_checkout_bytes");
  const { readModel, keywordIndex, cohort } = sealedModel(otherVintageBytes);
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: cohort,
    hydratedGroup: { groupId: "20261213T000000Z-aaaaaaaaaaaa", expectedGroupId: "20261213T000000Z-aaaaaaaaaaaa" },
    hydrationDigest: { expected: "digest-a", actual: "digest-a" },
  });
  assert.equal(entry.expect, "pass");
  assert.equal(result.ok, true, format(result));
  assert.notEqual(
    sourceModelFingerprint(checkoutBytes),
    readModel.coherence_receipt.source_model_fingerprint,
  );
});

test("hydrated source bytes from another vintage fail closed", () => {
  const entry = cohortCase("hydrated_bytes_from_another_vintage");
  const { readModel, keywordIndex, cohort } = sealedModel(otherVintageBytes);
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: cohort,
    hydratedGroup: { groupId: "group-a", expectedGroupId: "group-a" },
    hydrationDigest: { expected: "digest-a", actual: "digest-a" },
    ...checkoutBytes,
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
});

test("a stale hydration digest fails closed", () => {
  const entry = cohortCase("stale_input_digest");
  const { readModel, keywordIndex, cohort } = sealedModel(checkoutBytes);
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: cohort,
    hydratedGroup: { groupId: "group-a", expectedGroupId: "group-a" },
    hydrationDigest: { expected: "digest-sealed", actual: "digest-now" },
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
});

test("a hydrated tree for a different group fails closed", () => {
  const entry = cohortCase("wrong_group");
  const { readModel, keywordIndex, cohort } = sealedModel(checkoutBytes);
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: cohort,
    hydratedGroup: { groupId: "20261212T131810Z-7ecbaadd1c1e", expectedGroupId: "20261213T000000Z-aaaaaaaaaaaa" },
    hydrationDigest: { expected: "digest-a", actual: "digest-a" },
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
});

test("a tampered served model fails closed", () => {
  const entry = cohortCase("tampered_model");
  const { readModel, keywordIndex, cohort } = sealedModel(checkoutBytes);
  const tampered = {
    ...readModel,
    rows: [{ procurement_id: "procurement:contract:CT-TAMPERED", object_type: "procurement" }],
  };
  const result = checkProcurementIndexCoherence({
    readModel: tampered,
    keywordIndex,
    sourceCohort: cohort,
    ...checkoutBytes,
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
});

test("a tampered keyword index fails closed", () => {
  const entry = cohortCase("tampered_index");
  const { readModel, cohort } = sealedModel(checkoutBytes);
  const keywordIndex = keywordIndexFromDocuments(
    [...fixture.keyword_documents, fixture.index_only_document],
    readModel,
  );
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: cohort,
    hydratedGroup: { groupId: "group-a", expectedGroupId: "group-a" },
    hydrationDigest: { expected: "digest-a", actual: "digest-a" },
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
});

test("a sealed digest that no longer matches its fingerprint fails closed", () => {
  const entry = cohortCase("changed_provenance");
  const { readModel, keywordIndex, cohort } = sealedModel(checkoutBytes);
  const changed = {
    ...cohort,
    sources: cohort.sources.map((source, index) => (
      index === 0 ? { ...source, sha256: "ab".repeat(32) } : source
    )),
  };
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    sourceCohort: changed,
    hydratedGroup: { groupId: "group-a", expectedGroupId: "group-a" },
    hydrationDigest: { expected: "digest-a", actual: "digest-a" },
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
  assert.notEqual(fingerprintFromSourceCohort(changed), changed.source_model_fingerprint);
});

test("a stored fingerprint that merely copies the receipt is not provenance", () => {
  const entry = cohortCase("stored_fingerprint_is_not_evidence");
  const honest = sealedModel(checkoutBytes);
  const other = sourceCohortFromBytes(otherVintageBytes);
  const lying = {
    ...other,
    source_model_fingerprint: honest.cohort.source_model_fingerprint,
  };
  assert.equal(lying.source_model_fingerprint, honest.readModel.coherence_receipt.source_model_fingerprint);
  assert.notEqual(fingerprintFromSourceCohort(lying), lying.source_model_fingerprint);
  const result = checkProcurementIndexCoherence({
    readModel: honest.readModel,
    keywordIndex: honest.keywordIndex,
    sourceCohort: lying,
    hydratedGroup: { groupId: "group-a", expectedGroupId: "group-a" },
    hydrationDigest: { expected: "digest-a", actual: "digest-a" },
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
  assert.ok(findingCodes(result).includes("source_fingerprint_mismatch"));
});

test("a hydrated group with no sealed cohort fails closed", () => {
  const entry = cohortCase("missing_source_provenance");
  const { readModel, keywordIndex } = coherentPair({ fingerprint: "b6".repeat(32) });
  const result = checkProcurementIndexCoherence({
    readModel,
    keywordIndex,
    hydratedGroup: { groupId: "20261212T131810Z-7ecbaadd1c1e", expectedGroupId: "20261212T131810Z-7ecbaadd1c1e" },
    hydrationDigest: { expected: "digest-live", actual: "digest-live" },
  });
  assert.equal(result.ok, false);
  assert.ok(findingCodes(result).includes(entry.expect));
  assert.equal(findingCodes(result).includes("source_fingerprint_mismatch"), false);
});

test("staging a procurement group requires the sealed cohort and the same bytes", () => {
  const { readModel, cohort } = sealedModel(checkoutBytes);
  const root = mkdtempSync(join(tmpdir(), "procurement-source-cohort-"));
  const modelPath = join(root, "site/data/shared_procurement_read_model.json");
  try {
    mkdirSync(join(root, "site/data"), { recursive: true });
    const { source_cohort: _ignored, ...withoutCohort } = readModel;
    writeFileSync(modelPath, JSON.stringify(withoutCohort));
    assert.throws(() => assertProcurementSourceCohort(root), /missing a sealed spine, awards, and MTA source cohort/);
    writeFileSync(modelPath, JSON.stringify(readModel));
    assert.throws(
      () => assertProcurementSourceCohort(root),
      new RegExp(`spine:${cohort.sources[0].sha256}`),
    );
    writeFileSync(join(root, SPINE_SOURCE_PATH), Buffer.from("different-spine"));
    writeFileSync(join(root, AWARDS_SOURCE_PATH), checkoutBytes.awardsBytes);
    writeFileSync(join(root, MTA_SOURCE_PATH), checkoutBytes.mtaBytes);
    assert.throws(() => assertProcurementSourceCohort(root), /do not match the sealed source cohort/);
    writeFileSync(join(root, SPINE_SOURCE_PATH), checkoutBytes.spineBytes);
    assert.deepEqual(assertProcurementSourceCohort(root), cohort);
    const lying = {
      ...readModel,
      source_cohort: { ...cohort, source_model_fingerprint: "cd".repeat(32) },
    };
    writeFileSync(modelPath, JSON.stringify(lying));
    assert.throws(() => assertProcurementSourceCohort(root), /does not recompute/);
    const driftedReceipt = {
      ...readModel,
      coherence_receipt: {
        ...readModel.coherence_receipt,
        source_model_fingerprint: "ef".repeat(32),
      },
    };
    writeFileSync(modelPath, JSON.stringify(driftedReceipt));
    assert.throws(() => assertProcurementSourceCohort(root), /does not match the sealed source cohort/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the deploy check CLI checks source bytes instead of the receipt alone", () => {
  const fingerprint = sourceModelFingerprint(checkoutBytes);
  const { readModel, keywordIndex } = coherentPair({ fingerprint });
  const root = mkdtempSync(join(tmpdir(), "procurement-index-coherence-cli-"));
  try {
    mkdirSync(join(root, "site/data"), { recursive: true });
    writeFileSync(join(root, SPINE_SOURCE_PATH), checkoutBytes.spineBytes);
    writeFileSync(join(root, AWARDS_SOURCE_PATH), checkoutBytes.awardsBytes);
    writeFileSync(join(root, MTA_SOURCE_PATH), checkoutBytes.mtaBytes);
    const modelPath = join(root, "read-model.json");
    const indexPath = join(root, "keyword-index.json");
    writeFileSync(modelPath, JSON.stringify(readModel));
    writeFileSync(indexPath, JSON.stringify(keywordIndex));
    const ok = spawnSync(process.execPath, [
      checker,
      "--read-model", modelPath,
      "--keyword-index", indexPath,
      "--source-dir", root,
    ], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    writeFileSync(join(root, SPINE_SOURCE_PATH), Buffer.from("drifted-spine"));
    const drifted = spawnSync(process.execPath, [
      checker,
      "--read-model", modelPath,
      "--keyword-index", indexPath,
      "--source-dir", root,
    ], { encoding: "utf8" });
    assert.notEqual(drifted.status, 0);
    assert.match(drifted.stderr, /source_fingerprint_mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the deploy check CLI refuses a hydrated group id other than the pin", () => {
  const { readModel, keywordIndex } = sealedModel(checkoutBytes);
  const root = mkdtempSync(join(tmpdir(), "procurement-index-coherence-group-"));
  const pinned = "20261213T000000Z-aaaaaaaaaaaa";
  const actual = "20261212T131810Z-7ecbaadd1c1e";
  try {
    mkdirSync(join(root, "ops/first-class-refresh"), { recursive: true });
    mkdirSync(join(root, "site/data"), { recursive: true });
    writeFileSync(join(root, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify({
      release_groups: { procurement: { schema_major: 1, members: [
        { dataset_id: "shared-procurement-read-model", document: "site/data/shared_procurement_read_model.json", document_schema: "x", vintage_field: "generated_at", source_policy_id: "p" },
      ] } },
      datasets: [{ dataset_id: "shared-procurement-read-model", paths: ["site/data/shared_procurement_read_model.json"] }],
    }));
    const modelPath = join(root, "site/data/shared_procurement_read_model.json");
    const indexPath = join(root, "keyword-index.json");
    writeFileSync(modelPath, JSON.stringify(readModel));
    writeFileSync(indexPath, JSON.stringify(keywordIndex));
    const digest = treeInputDigest(root);
    mkdirSync(join(root, ".artifacts"), { recursive: true });
    writeFileSync(join(root, INPUT_RECEIPT_PATH), JSON.stringify({
      schema: INPUT_RECEIPT_SCHEMA,
      status: "hydrated",
      group_id: actual,
      input_digest: digest,
    }));
    const refused = spawnSync(process.execPath, [
      checker,
      "--read-model", modelPath,
      "--keyword-index", indexPath,
      "--source-dir", root,
    ], {
      encoding: "utf8",
      env: { ...process.env, CITYSCROLL_PROCUREMENT_GROUP_ID: pinned },
    });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /wrong_group/);
    const accepted = spawnSync(process.execPath, [
      checker,
      "--read-model", modelPath,
      "--keyword-index", indexPath,
      "--source-dir", root,
    ], {
      encoding: "utf8",
      env: { ...process.env, CITYSCROLL_PROCUREMENT_GROUP_ID: actual },
    });
    assert.equal(accepted.status, 0, accepted.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function format(result) {
  return (result.findings || []).map((item) => `${item.code}: ${item.message}`).join("; ");
}
