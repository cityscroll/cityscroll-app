/**
 * A build that hydrated a procurement release group derives the Browse rows,
 * the Contracts capability index, the notice-subject buckets and the digest
 * from the group's model instead of rebuilding the model from the committed
 * inputs. These checks hold that derivation to the one the full build runs.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildSharedProcurementReadModelShardArtifacts,
  combineSharedProcurementReadModel,
} from "../site/procurement_read_model_shards.mjs";
import { deriveFromModel } from "../tools/build_shared_procurement_read_model.mjs";
import {
  INPUT_RECEIPT_PATH,
  INPUT_RECEIPT_SCHEMA,
  inputDigest,
  readHydratedInput,
  treeInputDigest,
} from "../tools/lib/procurement_release_input.mjs";

const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/procurement_index_coherence/index_only_object.json", import.meta.url),
  "utf8",
));

test("deriving from a model gives the same artifacts whether or not the coherence receipt is attached, and after a shard round trip", () => {
  const model = { ...fixture.read_model, coherence_receipt: { schema: "cityscroll.procurement_index_coherence.v1", source_model_fingerprint: "fp" } };
  const { coherence_receipt: _receipt, ...unsigned } = model;
  assert.deepEqual(deriveFromModel(model), deriveFromModel(unsigned));

  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  const reassembled = combineSharedProcurementReadModel(artifacts.manifest, artifacts.shards);
  assert.deepEqual(deriveFromModel(reassembled), deriveFromModel(model), "the hydrated shards derive what the in-memory model derives");
  assert.equal(deriveFromModel(model).browse.schema, "cityscroll.procurement_browse_rows.v1");
});

function treeWithRegistry() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cityscroll-hydrated-input-"));
  mkdirSync(path.join(root, "ops/first-class-refresh"), { recursive: true });
  mkdirSync(path.join(root, "site/data/shared_procurement_read_model"), { recursive: true });
  writeFileSync(path.join(root, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify({
    release_groups: { procurement: { schema_major: 1, members: [
      { dataset_id: "shared-procurement-read-model", document: "site/data/shared_procurement_read_model.json", document_schema: "x", vintage_field: "generated_at", source_policy_id: "p" },
    ] } },
    datasets: [{ dataset_id: "shared-procurement-read-model", paths: ["site/data/shared_procurement_read_model.json", "site/data/shared_procurement_read_model"] }],
  }));
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), "{}\n");
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model/shard-000.json"), "{\"rows\":[]}\n");
  return root;
}

test("a hydrated-input receipt counts only while the files on disk still match its digest", () => {
  const root = treeWithRegistry();
  try {
    assert.equal(readHydratedInput(root), null, "an unhydrated tree builds from its committed inputs");
    const digest = treeInputDigest(root);
    const receipt = { schema: INPUT_RECEIPT_SCHEMA, status: "hydrated", group_id: "20261130T190000Z-aaaaaaaaaaaa", input_digest: digest };
    mkdirSync(path.join(root, ".artifacts"), { recursive: true });
    writeFileSync(path.join(root, INPUT_RECEIPT_PATH), JSON.stringify(receipt));
    assert.equal(readHydratedInput(root).group_id, receipt.group_id);

    // A data-condition receipt is not an input.
    writeFileSync(path.join(root, INPUT_RECEIPT_PATH), JSON.stringify({ ...receipt, status: "data_condition" }));
    assert.equal(readHydratedInput(root), null);

    // A tree edited after hydration is neither the committed input nor the group.
    writeFileSync(path.join(root, INPUT_RECEIPT_PATH), JSON.stringify(receipt));
    writeFileSync(path.join(root, "site/data/shared_procurement_read_model/shard-000.json"), "{\"rows\":[1]}\n");
    assert.throws(() => readHydratedInput(root), /no longer match its digest/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the input digest is order-independent and sensitive to every file's digest and length", () => {
  const a = { path: "a.json", sha256: "1".repeat(64), bytes: 10 };
  const b = { path: "b.json", sha256: "2".repeat(64), bytes: 20 };
  assert.equal(inputDigest([a, b]), inputDigest([b, a]));
  assert.notEqual(inputDigest([a, b]), inputDigest([a, { ...b, bytes: 21 }]));
  assert.notEqual(inputDigest([a, b]), inputDigest([a, { ...b, sha256: "3".repeat(64) }]));
});
