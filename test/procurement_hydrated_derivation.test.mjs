/**
 * A build that hydrated a procurement release group derives the Browse rows,
 * the Contracts capability index, the notice-subject buckets and the digest
 * from the group's model instead of rebuilding the model from the committed
 * inputs. These checks hold that derivation to the one the full build runs.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildProcurementBrowsePopulationShardArtifacts } from "../site/procurement_browse_population_shards.mjs";
import {
  buildSharedProcurementReadModelShardArtifacts,
  combineSharedProcurementReadModel,
} from "../site/procurement_read_model_shards.mjs";
import { buildSharedProcurementReadModel } from "../site/shared_procurement_read_model.mjs";
import {
  deriveFromModel,
  derivePinnedInputsFromHydratedGroup,
} from "../tools/build_shared_procurement_read_model.mjs";
import { derivedReleasePinDigests } from "../tools/lib/notice_subject_release_pins.mjs";
import { hostedReleasePins, verifyReleasePins } from "../tools/lib/refresh_publication.mjs";
import { NOTICE_SUBJECT_BUCKET_COUNT } from "../capabilities/procurement_lifecycle_spine_read.mjs";
import { readProcurementBrowsePopulation } from "../tools/lib/procurement_browse_population_io.mjs";
import {
  INPUT_RECEIPT_PATH,
  INPUT_RECEIPT_SCHEMA,
  inputDigest,
  readHydratedInput,
  treeInputDigest,
} from "../tools/lib/procurement_release_input.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILDER = path.join(REPO, "tools/build_shared_procurement_read_model.mjs");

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

    writeFileSync(path.join(root, INPUT_RECEIPT_PATH), "{");
    assert.throws(() => readHydratedInput(root), /not JSON/);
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

const cohort = JSON.parse(readFileSync(
  new URL("./fixtures/procurement_search/golden_cohort.json", import.meta.url),
  "utf8",
));

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function groupBytes(root) {
  const model = path.join(root, "site/data/shared_procurement_read_model.json");
  const awards = path.join(root, "site/data/money_award_links.json");
  const shardDir = path.join(root, "site/data/shared_procurement_read_model");
  const shards = existsSync(shardDir)
    ? readFileSync(model, "utf8").includes("shard-")
      ? JSON.parse(readFileSync(model, "utf8")).shards.map((descriptor) => sha256File(path.join(root, "site/data", descriptor.path)))
      : []
    : [];
  return {
    model: sha256File(model),
    awards: sha256File(awards),
    shards,
  };
}

function cohortModel() {
  const built = buildSharedProcurementReadModel({
    sourceRecords: cohort.source_records,
    generatedAt: cohort.generated_at,
  });
  return {
    ...built,
    coherence_receipt: {
      schema: "cityscroll.procurement_index_coherence.v1",
      source_model_fingerprint: "ab".repeat(32),
      generated_at: built.generated_at,
    },
  };
}

function releaseRegistry() {
  return {
    release_groups: {
      procurement: {
        schema_major: 1,
        members: [
          {
            dataset_id: "shared-procurement-read-model",
            document: "site/data/shared_procurement_read_model.json",
            document_schema: "cityscroll.shared_procurement_read_model.v1",
            vintage_field: "generated_at",
            source_policy_id: "contracts-procurement-rows",
          },
          {
            dataset_id: "money-award-links",
            document: "site/data/money_award_links.json",
            document_schema: "cityscroll.money_award_links.v1",
            vintage_field: "generated_at",
            source_policy_id: "contracts-award-links",
          },
        ],
      },
    },
    datasets: [
      {
        dataset_id: "shared-procurement-read-model",
        paths: ["site/data/shared_procurement_read_model.json", "site/data/shared_procurement_read_model"],
      },
      {
        dataset_id: "money-award-links",
        paths: ["site/data/money_award_links.json"],
      },
    ],
  };
}

/** A disposable checkout whose only procurement input is one hydrated group. */
function hydratedCohortTree() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cityscroll-derived-browse-"));
  const model = cohortModel();
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  writeJson(path.join(root, "ops/first-class-refresh/r2-data-plane-datasets.json"), releaseRegistry());
  writeJson(path.join(root, "site/data/shared_procurement_read_model.json"), artifacts.manifest);
  artifacts.shards.forEach((shard, index) => {
    writeJson(path.join(root, "site/data", artifacts.manifest.shards[index].path), shard);
  });
  writeJson(path.join(root, "site/data/money_award_links.json"), {
    schema: "cityscroll.money_award_links.v1",
    generated_at: model.generated_at,
  });
  const receipt = {
    schema: INPUT_RECEIPT_SCHEMA,
    status: "hydrated",
    group_id: "20260818T200000Z-cohortcohort",
    input_digest: treeInputDigest(root),
  };
  writeJson(path.join(root, INPUT_RECEIPT_PATH), receipt);
  return { root, model, receipt };
}

function runDerived(root, extraArgs = []) {
  return spawnSync(process.execPath, [BUILDER, "--derived-only", "--source-dir", root, ...extraArgs], {
    encoding: "utf8",
  });
}

test("a reader of the pinned Browse population fails closed while a named shard is absent", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cityscroll-missing-browse-shard-"));
  try {
    const indexPath = path.join(root, "site/data/procurement_browse_rows.json");
    writeJson(indexPath, {
      schema: "cityscroll.procurement_browse_rows.v1",
      representation: "sharded",
      shards: [{ path: "procurement_browse_rows_population/shard-000.json", bytes: 1, row_count: 1 }],
    });
    assert.throws(
      () => readProcurementBrowsePopulation(indexPath),
      (error) => error.code === "ENOENT" && /shard-000\.json$/.test(error.path),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("derived-only procurement inputs require the hydrated digest and never rebuild the group from Git", () => {
  const absent = mkdtempSync(path.join(os.tmpdir(), "cityscroll-derived-absent-"));
  try {
    const beforeGit = spawnSync("git", ["status", "--porcelain"], { cwd: REPO, encoding: "utf8" }).stdout;
    const run = runDerived(absent);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /refusing to build a replacement from Git/);
    assert.equal(existsSync(path.join(absent, "site/data/shared_procurement_read_model.json")), false);
    assert.equal(existsSync(path.join(absent, "site/data/procurement_browse_rows_population")), false);
    const afterGit = spawnSync("git", ["status", "--porcelain"], { cwd: REPO, encoding: "utf8" }).stdout;
    assert.equal(afterGit, beforeGit, "a refused derivation must not write a replacement into this checkout");
  } finally {
    rmSync(absent, { recursive: true, force: true });
  }
});

test("a corrupt hydrated digest is refused without rewriting the release group or publishing Browse shards", () => {
  const { root } = hydratedCohortTree();
  try {
    const before = groupBytes(root);
    const awards = path.join(root, "site/data/money_award_links.json");
    const corrupted = readFileSync(awards);
    writeFileSync(awards, Buffer.concat([corrupted, Buffer.from("\n")]));
    const run = runDerived(root);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /no longer match its digest/);
    assert.deepEqual(groupBytes(root).model, before.model);
    assert.deepEqual(groupBytes(root).shards, before.shards);
    assert.deepEqual(readFileSync(awards), Buffer.concat([corrupted, Buffer.from("\n")]));
    assert.equal(existsSync(path.join(root, "site/data/procurement_browse_rows_population/shard-000.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pinned Browse inputs are derived from the hydrated group, and the population reader follows every shard", () => {
  const { root, model } = hydratedCohortTree();
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("network forbidden");
  };
  try {
    const indexPath = path.join(root, "site/data/procurement_browse_rows.json");
    writeJson(indexPath, {
      schema: "cityscroll.procurement_browse_rows.v1",
      generated_at: "2000-01-01T00:00:00Z",
      representation: "sharded",
      shards: [{ path: "procurement_browse_rows_population/shard-000.json", bytes: 1, row_count: 1 }],
    });
    assert.throws(() => readProcurementBrowsePopulation(indexPath), (error) => error.code === "ENOENT");

    const before = groupBytes(root);
    const derived = derivePinnedInputsFromHydratedGroup(root);
    assert.equal(fetchCalls, 0);
    assert.equal(derived.browse.generated_at, model.generated_at);
    assert.deepEqual(groupBytes(root), before, "derivation must not mutate the hydrated release group");

    const population = readProcurementBrowsePopulation(indexPath);
    const expected = deriveFromModel(model).browse;
    assert.equal(population.generated_at, model.generated_at);
    assert.deepEqual(
      population.rows.map((row) => row.procurement_id),
      expected.rows.map((row) => row.procurement_id),
    );
    assert.deepEqual(population.shards, undefined);
    const byId = new Map(model.rows.map((row) => [row.procurement_id, row]));
    for (const row of population.rows) {
      const source = byId.get(row.procurement_id);
      assert.ok(source, row.procurement_id);
      assert.equal(row.contract_id, source.identifiers.contract_id);
      assert.ok([source.identifiers.pin, source.identifiers.epin].includes(row.pin), row.pin);
    }
    assert.equal(population.rows[0].procurement_id, "procurement:contract:CT101520271400806");
    assert.equal(population.rows[0].pin, "01523BLA6681403R1");
    assert.equal(population.rows[0].contract_id, "CT101520271400806");
    assert.equal(population.rows[1].procurement_id, "procurement:contract:CT1841260001");
    assert.equal(population.rows[1].pin, "84126P0001001");
    assert.equal(population.rows[1].contract_id, "CT1841260001");

    const manifest = JSON.parse(readFileSync(indexPath, "utf8"));
    assert.deepEqual(manifest.shards.map((shard) => shard.path), [
      "procurement_browse_rows_population/shard-000.json",
    ]);
    for (const descriptor of manifest.shards) {
      assert.equal(existsSync(path.join(root, "site/data", descriptor.path)), true, descriptor.path);
    }

    const largestSingleRow = Math.max(...population.rows.map((row) => (
      buildProcurementBrowsePopulationShardArtifacts({ ...population, rows: [row] }).manifest.shards[0].bytes
    )));
    const split = buildProcurementBrowsePopulationShardArtifacts(population, { maxShardBytes: largestSingleRow });
    assert.deepEqual(split.manifest.shards.map((shard) => shard.path), [
      "procurement_browse_rows_population/shard-000.json",
      "procurement_browse_rows_population/shard-001.json",
    ]);
    const splitRoot = mkdtempSync(path.join(os.tmpdir(), "cityscroll-browse-split-"));
    try {
      const splitIndex = path.join(splitRoot, "procurement_browse_rows.json");
      writeJson(splitIndex, split.manifest);
      split.shards.forEach((shard, index) => {
        writeJson(path.join(splitRoot, split.manifest.shards[index].path), shard);
      });
      const reread = readProcurementBrowsePopulation(splitIndex);
      assert.deepEqual(reread.rows.map((row) => row.procurement_id), population.rows.map((row) => row.procurement_id));
      assert.equal(reread.rows[0].contract_id, "CT101520271400806");
      assert.equal(reread.rows[1].contract_id, "CT1841260001");
    } finally {
      rmSync(splitRoot, { recursive: true, force: true });
    }

    const check = runDerived(root, ["--check"]);
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /procurement artifacts current/);
    assert.deepEqual(groupBytes(root), before);
  } finally {
    globalThis.fetch = previousFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Browse query rows are written without indentation, at the size the query manifest records", () => {
  // The query rows are one published file read whole by JSON.parse. Indented
  // two spaces, the nightly refresh's 21,963 rows were 18.97 MiB, past the
  // 18 MiB headroom under the 24 MiB Pages file guard; written compact they
  // are 15.22 MiB. Nothing reads the indentation, so it must not be published.
  const { root } = hydratedCohortTree();
  try {
    derivePinnedInputsFromHydratedGroup(root);
    const rowsPath = path.join(root, "site/data/procurement_browse_query_rows.json");
    const written = readFileSync(rowsPath, "utf8");
    const artifact = JSON.parse(written);
    assert.ok(artifact.query_rows.length > 0);
    assert.equal(written, `${JSON.stringify(artifact)}\n`, "the query rows are written compact");
    const manifest = JSON.parse(readFileSync(path.join(root, "site/data/procurement_browse_query.json"), "utf8"));
    assert.equal(manifest.query_rows_bytes, Buffer.byteLength(written), "the manifest records the bytes it serves");
    const check = runDerived(root, ["--check"]);
    assert.equal(check.status, 0, check.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("notice-subject pin digests require a hydrated procurement group", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cityscroll-derived-unhydrated-"));
  try {
    assert.throws(() => derivedReleasePinDigests(root), /hydrated procurement group/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hosted refresh authenticates notice-subject buckets against the hydrated group, not the lookup-tail pin", () => {
  const { root } = hydratedCohortTree();
  try {
    const pinDir = path.join(REPO, "ops/first-class-refresh");
    const destDir = path.join(root, "ops/first-class-refresh");
    for (const name of readdirSync(pinDir)) {
      if (name.endsWith("-release-pin.json")) copyFileSync(path.join(pinDir, name), path.join(destDir, name));
    }
    const defaultsPath = "site/data/land_default_ulurp.json";
    const defaultsBody = readFileSync(path.join(REPO, defaultsPath));
    const defaultsDigest = createHash("sha256").update(defaultsBody).digest("hex");
    const catalogPath = "site/data/land_project_catalog.json";
    const catalogBody = JSON.stringify({
      sources: { defaults: { path: defaultsPath, sha256: defaultsDigest } },
    });
    const catalogDigest = createHash("sha256").update(catalogBody).digest("hex");
    for (const name of readdirSync(destDir).filter((entry) => entry.endsWith("-release-pin.json"))) {
      const pin = JSON.parse(readFileSync(path.join(destDir, name), "utf8"));
      let changed = false;
      for (const dataset of pin.datasets || []) {
        for (const file of dataset.files || []) {
          if (file.path !== catalogPath) continue;
          file.sha256 = catalogDigest;
          file.bytes = Buffer.byteLength(catalogBody);
          changed = true;
        }
      }
      if (changed) writeFileSync(path.join(destDir, name), JSON.stringify(pin));
    }
    mkdirSync(path.dirname(path.join(root, defaultsPath)), { recursive: true });
    writeFileSync(path.join(root, defaultsPath), defaultsBody);
    writeFileSync(path.join(root, catalogPath), catalogBody);

    const bucket = "site/data/notice_procurement_subjects/bucket-00.json";
    const bucketFile = path.join(root, bucket);
    mkdirSync(path.dirname(bucketFile), { recursive: true });
    writeFileSync(bucketFile, "{\"schema\":\"stale-pin\"}\n");
    const staleDigest = sha256File(bucketFile);
    const pinned = JSON.parse(readFileSync(path.join(destDir, "lookup-tail-release-pin.json"), "utf8"));
    const published = pinned.datasets
      .find((dataset) => dataset.dataset_id === "notice-procurement-subject-buckets")
      .files.find((file) => file.path === bucket).sha256;
    assert.notEqual(published, staleDigest);

    derivePinnedInputsFromHydratedGroup(root);
    const digests = derivedReleasePinDigests(root);
    assert.equal(digests.size, NOTICE_SUBJECT_BUCKET_COUNT);
    assert.equal(digests.get(bucket), sha256File(bucketFile));
    assert.notEqual(digests.get(bucket), published);
    assert.throws(
      () => verifyReleasePins(root, new Map([[bucket, published]])),
      new RegExp(`missing or mismatched pinned release input: ${bucket}`),
    );

    const pins = hostedReleasePins(root);
    assert.equal(pins.get(bucket), digests.get(bucket));
    assert.notEqual(pins.get(defaultsPath), undefined);
    verifyReleasePins(root, new Map([[bucket, pins.get(bucket)]]));
    writeFileSync(bucketFile, "{\"schema\":\"tampered\"}\n");
    assert.throws(
      () => verifyReleasePins(root, new Map([[bucket, pins.get(bucket)]])),
      new RegExp(`missing or mismatched pinned release input: ${bucket}`),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
