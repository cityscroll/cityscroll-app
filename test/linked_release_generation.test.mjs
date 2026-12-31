import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { releaseGroupProducerArtifactIds } from "../tools/first_class_refresh.mjs";
import {
  LAND_BUILDERS,
  LAND_CATALOG_PATH,
  LAND_DEFAULT_PATH,
  LAND_LINKED_DATASETS,
  ORG_ENTITY_GEO_PIN,
  LOOKUP_TAIL_PIN,
  ZAP_BBL_PATH,
  ZAP_PROJECTS_PATH,
  bindLandGeneration,
  classifyRetainedGenerations,
  observedAtFor,
  proposeLandLinkedGeneration,
  proposeRetainedPinGenerations,
  PUBLISHED_SOURCE_ARTIFACT_IDS,
  PUBLISHED_SOURCE_OWNER,
  RETAINED_PIN_ARTIFACT_IDS,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_OWNER,
  sha256Hex,
  splicePinDataset,
  updatePinText,
} from "../tools/lib/linked_release_generation.mjs";
import { PUBLISH_WAIT_MS, runLandLinkedBuild, runLandLinkedPropose } from "../tools/refresh_linked_land_generation.mjs";
import { runRetainedPinPropose } from "../tools/refresh_retained_pin_generations.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VINTAGE = "2026-12-10T22:46:39.021Z";
const PROJECTS_AT = "2026-12-13T15:21:43.000Z";
const BBL_AT = "2026-12-10T12:22:19.000Z";

function generation() {
  const defaultsText = JSON.stringify({ generated_at: VINTAGE, projects: [{ project_id: "2023M0452" }] });
  const zapProjectsText = JSON.stringify({ materialized_at: PROJECTS_AT, rows: [{ project_id: "2023M0452" }] });
  const zapBblText = JSON.stringify({ materialized_at: BBL_AT, rows: [{ project_id: "2023M0452" }] });
  const defaultsSha = sha256Hex(defaultsText);
  const projectsSha = sha256Hex(zapProjectsText);
  const catalogText = JSON.stringify({
    generated_at: VINTAGE,
    sources: {
      defaults: { path: LAND_DEFAULT_PATH, sha256: defaultsSha },
      warehouse: { path: ZAP_PROJECTS_PATH, sha256: projectsSha },
    },
    generation: { content_id: "fnv1a32:fixture:1" },
  });
  return { defaultsText, zapProjectsText, zapBblText, catalogText, bindingResult: bindLandGeneration({
    defaultsText, catalogText, zapProjectsText, zapBblText,
  }) };
}

function pins() {
  return {
    [LOOKUP_TAIL_PIN]: {
      datasets: [
        {
          dataset_id: "staffing-exams",
          release_id: "20261213T152134Z-4857eac71ff3",
          files: [{ path: "site/data/staffing_exams.json", sha256: "a".repeat(64), bytes: 10 }],
        },
        {
          dataset_id: "zap-projects-warehouse-lookup",
          release_id: "prior-projects",
          files: [{ path: ZAP_PROJECTS_PATH, sha256: "b".repeat(64), bytes: 20 }],
        },
        {
          dataset_id: "land-project-catalog",
          release_id: "prior-catalog",
          files: [{ path: LAND_CATALOG_PATH, sha256: "c".repeat(64), bytes: 30 }],
        },
      ],
    },
    [ORG_ENTITY_GEO_PIN]: {
      datasets: [
        {
          dataset_id: "zap-bbl-warehouse-lookup",
          release_id: "prior-bbl",
          files: [{ path: ZAP_BBL_PATH, sha256: "d".repeat(64), bytes: 40 }],
        },
        {
          dataset_id: "property-resident-snapshot",
          release_id: "prior-property",
          files: [{ path: "site/data/property_resident_snapshot.json", sha256: "e".repeat(64), bytes: 50 }],
        },
      ],
    },
  };
}

function publications(bound, { fail = null, digest = null } = {}) {
  const out = {};
  for (const dataset of LAND_LINKED_DATASETS) {
    if (dataset.dataset_id === fail) {
      out[dataset.dataset_id] = { ok: false, reason: "upload_failure", changed: false };
      break;
    }
    const expected = dataset.dataset_id === "land-project-catalog"
      ? bound.catalog
      : dataset.dataset_id === "zap-projects-warehouse-lookup" ? bound.zap_projects : bound.zap_bbl;
    out[dataset.dataset_id] = {
      ok: true,
      changed: true,
      release_id: `next-${dataset.dataset_id}`,
      previous_release_id: `prior-${dataset.dataset_id}`,
      files: [{
        path: dataset.path,
        sha256: digest || expected.sha256,
        bytes: expected.bytes,
      }],
    };
  }
  return out;
}

test("the catalog publisher can skip a linked dataset and rejects a bare flag", () => {
  const script = join(ROOT, "tools/publish_data_release.mjs");
  const bare = spawnSync(process.execPath, [script, "--skip-dataset"], { encoding: "utf8" });
  assert.notEqual(bare.status, 0);
  assert.match(`${bare.stderr}`, /--skip-dataset requires a dataset id/);
  const named = spawnSync(process.execPath, [script, "--skip-dataset", "land-project-catalog"], { encoding: "utf8" });
  assert.notEqual(named.status, 0);
  assert.match(`${named.stderr}`, /specify --store-dir/);
  assert.doesNotMatch(`${named.stderr}`, /unexpected argument/);
});

test("land defaults are built before both ZAP inputs, the catalog, and consumers", () => {
  assert.deepEqual(LAND_BUILDERS[0], ["tools/build_batch_precompute_snapshots.mjs", "--land-only"]);
  const names = LAND_BUILDERS.map((command) => command[0]);
  assert.ok(names.indexOf("tools/build_zap_bbl_warehouse_lookup.mjs") < names.indexOf("tools/build_land_project_catalog.mjs"));
  assert.ok(names.indexOf("tools/build_zap_warehouse_lookup.mjs") < names.indexOf("tools/build_land_project_catalog.mjs"));
  assert.equal(names.at(-1), "tools/build_land_project_catalog.mjs");
});

test("a bound generation records the defaults digest on the catalog and both ZAP inputs", () => {
  const { bindingResult } = generation();
  assert.equal(bindingResult.ok, true);
  const { binding } = bindingResult;
  assert.equal(binding.catalog.defaults_sha256, binding.defaults.sha256);
  assert.equal(binding.zap_projects.defaults_sha256, binding.defaults.sha256);
  assert.equal(binding.zap_bbl.defaults_sha256, binding.defaults.sha256);
  assert.equal(binding.catalog.warehouse_sha256, binding.zap_projects.sha256);
  assert.equal(observedAtFor(binding, "land-project-catalog"), VINTAGE);
  assert.equal(observedAtFor(binding, "zap-projects-warehouse-lookup"), PROJECTS_AT);
  assert.equal(observedAtFor(binding, "zap-bbl-warehouse-lookup"), BBL_AT);
});

test("a successful publication proposes only the linked pin rows", () => {
  const { bindingResult } = generation();
  const before = pins();
  const decision = proposeLandLinkedGeneration({
    bindingResult,
    pins: before,
    publications: publications(bindingResult.binding),
  });
  assert.equal(decision.propose, true);
  assert.equal(decision.status, "proposed");
  const staffing = decision.pins[LOOKUP_TAIL_PIN].datasets.find((row) => row.dataset_id === "staffing-exams");
  const property = decision.pins[ORG_ENTITY_GEO_PIN].datasets.find((row) => row.dataset_id === "property-resident-snapshot");
  assert.equal(staffing.release_id, "20261213T152134Z-4857eac71ff3");
  assert.equal(property.release_id, "prior-property");
  assert.equal(
    decision.pins[LOOKUP_TAIL_PIN].datasets.find((row) => row.dataset_id === "land-project-catalog").release_id,
    "next-land-project-catalog",
  );
  assert.equal(decision.pins[LOOKUP_TAIL_PIN].datasets.find((row) => row.dataset_id === "land-project-catalog").files[0].sha256,
    bindingResult.binding.catalog.sha256);
});

test("a moved dependency, mismatched digest, or upload failure retains every prior row", () => {
  const sample = generation();
  const before = pins();
  const moved = JSON.parse(sample.catalogText);
  moved.sources.defaults.path = "site/data/moved_land_default.json";
  const movedResult = bindLandGeneration({ ...sample, catalogText: JSON.stringify(moved) });
  assert.equal(movedResult.ok, false);
  assert.equal(movedResult.gaps[0].reason, "moved_dependency");
  const movedDecision = proposeLandLinkedGeneration({ bindingResult: movedResult, pins: before, publications: {} });
  assert.equal(movedDecision.propose, false);
  assert.deepEqual(movedDecision.pins, before);

  const mismatched = proposeLandLinkedGeneration({
    bindingResult: sample.bindingResult,
    pins: before,
    publications: publications(sample.bindingResult.binding, { digest: "f".repeat(64) }),
  });
  assert.equal(mismatched.propose, false);
  assert.equal(mismatched.gaps[0].reason, "mismatched_digest");
  assert.deepEqual(mismatched.pins, before);
  assert.ok(mismatched.rollbacks.length > 0);

  const uploaded = proposeLandLinkedGeneration({
    bindingResult: sample.bindingResult,
    pins: before,
    publications: publications(sample.bindingResult.binding, { fail: "zap-projects-warehouse-lookup" }),
  });
  assert.equal(uploaded.propose, false);
  assert.deepEqual(uploaded.gaps.map((row) => row.dataset_id), ["zap-projects-warehouse-lookup"]);
  assert.deepEqual(uploaded.rollbacks.map((row) => row.dataset_id), ["zap-bbl-warehouse-lookup"]);
  assert.equal(uploaded.pins[ORG_ENTITY_GEO_PIN].datasets.find((row) => row.dataset_id === "property-resident-snapshot").release_id, "prior-property");
});

test("a failed consumer check names the check and rolls back the set", () => {
  const { bindingResult } = generation();
  const decision = proposeLandLinkedGeneration({
    bindingResult,
    pins: pins(),
    publications: publications(bindingResult.binding),
    checks: [{ status: 1, dataset_id: "land-project-catalog", reason: "check_failed:tools/land_place_refresh.mjs --check" }],
  });
  assert.equal(decision.propose, false);
  assert.equal(decision.gaps[0].reason, "check_failed:tools/land_place_refresh.mjs --check");
  assert.equal(decision.rollbacks.length, LAND_LINKED_DATASETS.length);
});

test("pin text for one dataset does not rewrite a sibling", () => {
  const text = `{
  "datasets": [
    {
      "dataset_id": "staffing-exams",
      "release_id": "keep-me",
      "files": [{ "path": "site/data/staffing_exams.json", "sha256": "${"a".repeat(64)}", "bytes": 10 }]
    },
    {
      "dataset_id": "land-project-catalog",
      "release_id": "prior-catalog",
      "files": [{ "path": "${LAND_CATALOG_PATH}", "sha256": "${"c".repeat(64)}", "bytes": 30 }]
    }
  ]
}
`;
  const next = updatePinText(text, "land-project-catalog", {
    release_id: "next-catalog",
    sha256: "1".repeat(64),
    bytes: 31,
  });
  assert.match(next, /"dataset_id": "staffing-exams"[\s\S]*"release_id": "keep-me"/);
  assert.match(next, /"dataset_id": "land-project-catalog"[\s\S]*"release_id": "next-catalog"/);
  assert.match(next, new RegExp(`"sha256": "${"1".repeat(64)}"`));
  assert.doesNotMatch(next, /"sha256": "${"a".repeat(64)}".*"sha256": "${"1".repeat(64)}".*"bytes": 10/s);
});

test("a failed build restores the previous defaults and names that dataset", () => {
  withTempDirSync("land-linked-build", (root) => {
    const file = join(root, LAND_DEFAULT_PATH);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "prior-defaults");
    const decision = runLandLinkedBuild({
      root,
      spawn(_executable, args) {
        assert.match(args[0], /build_batch_precompute_snapshots\.mjs$/);
        assert.equal(args[1], "--land-only");
        writeFileSync(file, "partial-defaults");
        return { status: 1 };
      },
    });
    assert.equal(decision.status, "gap");
    assert.equal(decision.gaps[0].dataset_id, "land-default");
    assert.equal(readFileSync(file, "utf8"), "prior-defaults");
  });
});

test("propose publishes the bound bytes, checks them, and leaves siblings in place", () => {
  withTempDirSync("land-linked-propose", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const sample = generation();
    for (const [rel, text] of [
      [LAND_DEFAULT_PATH, sample.defaultsText],
      [ZAP_PROJECTS_PATH, sample.zapProjectsText],
      [ZAP_BBL_PATH, sample.zapBblText],
      [LAND_CATALOG_PATH, sample.catalogText],
    ]) {
      const file = join(source, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    const before = pins();
    for (const [rel, pin] of Object.entries(before)) {
      const file = join(work, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
    }
    mkdirSync(dirname(join(work, LAND_DEFAULT_PATH)), { recursive: true });
    writeFileSync(join(work, LAND_DEFAULT_PATH), "old-defaults");
    const calls = [];
    const decision = runLandLinkedPropose({
      sourceRoot: source,
      worktree: work,
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket", CITYSCROLL_R2_PUBLISH_CHANNEL: "staging" },
      spawn(_executable, args) {
        calls.push(args);
        const datasetFlag = args.indexOf("--dataset");
        if (datasetFlag !== -1) {
          const datasetId = args[datasetFlag + 1];
          const observed = args[args.indexOf("--observed-at") + 1];
          if (datasetId === "land-project-catalog") assert.equal(observed, VINTAGE);
          if (datasetId === "zap-projects-warehouse-lookup") assert.equal(observed, PROJECTS_AT);
          writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
            dataset_id: datasetId,
            release_id: `next-${datasetId}`,
            previous_release_id: `prior-${datasetId}`,
            changed: true,
          }));
          return { status: 0 };
        }
        return { status: 0 };
      },
    });
    assert.equal(decision.status, "proposed", JSON.stringify(decision.gaps));
    assert.equal(calls.filter((args) => args.includes("--rollback")).length, 0);
    assert.equal(readFileSync(join(work, LAND_DEFAULT_PATH), "utf8"), sample.defaultsText);
    const catalogPin = JSON.parse(readFileSync(join(work, LOOKUP_TAIL_PIN), "utf8"));
    assert.equal(catalogPin.datasets.find((row) => row.dataset_id === "staffing-exams").release_id, "20261213T152134Z-4857eac71ff3");
    assert.equal(catalogPin.datasets.find((row) => row.dataset_id === "land-project-catalog").release_id, "next-land-project-catalog");
    assert.ok(calls.some((args) => args.some((arg) => String(arg).endsWith("tools/land_place_refresh.mjs")) && args.includes("--check")));
    assert.ok(calls.some((args) => args.some((arg) => String(arg).endsWith("tools/build_land_project_catalog.mjs")) && args.includes("--check")));
    assert.ok(calls.some((args) => args.some((arg) => String(arg).endsWith("tools/build_keyword_search_index.mjs")) && args.includes("--check")));
    assert.ok(calls.some((args) => args.some((arg) => String(arg).endsWith("worker/scripts/build_remote_mcp_evidence.mjs")) && args.includes("--check")));
    // Keyword search reads the shared procurement read model, which no Land
    // pin carries: verification hydrates the active procurement group first.
    const hydrate = calls.findIndex((args) => String(args[0]).endsWith("tools/hydrate_r2_inputs.mjs"));
    const keyword = calls.findIndex((args) => String(args[0]).endsWith("tools/build_keyword_search_index.mjs"));
    assert.ok(hydrate !== -1 && hydrate < keyword);
    assert.ok(calls[hydrate].includes("--include-procurement"));
  });
});

test("an upload failure during propose rolls back the moved member and restores git bytes", () => {
  withTempDirSync("land-linked-upload", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const sample = generation();
    for (const [rel, text] of [
      [LAND_DEFAULT_PATH, sample.defaultsText],
      [ZAP_PROJECTS_PATH, sample.zapProjectsText],
      [ZAP_BBL_PATH, sample.zapBblText],
      [LAND_CATALOG_PATH, sample.catalogText],
    ]) {
      const file = join(source, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    for (const [rel, pin] of Object.entries(pins())) {
      const file = join(work, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
    }
    mkdirSync(dirname(join(work, LAND_DEFAULT_PATH)), { recursive: true });
    writeFileSync(join(work, LAND_DEFAULT_PATH), "old-defaults");
    const rollbacks = [];
    const hydrations = [];
    const decision = runLandLinkedPropose({
      sourceRoot: source,
      worktree: work,
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        if (args.includes("--rollback")) {
          rollbacks.push(args[args.indexOf("--rollback") + 1]);
          return { status: 0 };
        }
        if (!args.includes("--dataset")) {
          hydrations.push(args);
          return { status: 0 };
        }
        const datasetId = args[args.indexOf("--dataset") + 1];
        // It waits for another publisher, and one that does not finish in time is a failure.
        assert.equal(args[args.indexOf("--lock-wait-ms") + 1], String(PUBLISH_WAIT_MS));
        if (datasetId === "zap-projects-warehouse-lookup") return { status: 75, stderr: "WriterBlockedError: another writer holds production (pid 80058, publishing vendor-contracts, since 07:27)\n" };
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
          dataset_id: datasetId,
          release_id: `next-${datasetId}`,
          changed: true,
        }));
        return { status: 0 };
      },
    });
    assert.equal(decision.status, "gap");
    assert.deepEqual(decision.gaps.map((row) => row.dataset_id), ["zap-projects-warehouse-lookup"]);
    // On December 31, 2026 the receipt said "upload_failure" and nothing kept the publisher's own reason.
    const [failure] = decision.publication_failures;
    assert.deepEqual([failure.dataset_id, failure.exit_status], ["zap-projects-warehouse-lookup", 75]);
    assert.match(failure.stderr_tail, /another writer holds production \(pid 80058, publishing vendor-contracts/);
    assert.deepEqual(rollbacks, ["zap-bbl-warehouse-lookup"]);
    // The set is not proposed, so the pinned sources are staged again.
    assert.deepEqual(hydrations, [[join(work, "tools/hydrate_r2_inputs.mjs"), "--disposable-tree"]]);
    assert.equal(decision.retained_sources, "hydrated");
    assert.equal(readFileSync(join(work, LAND_DEFAULT_PATH), "utf8"), "old-defaults");
    const property = JSON.parse(readFileSync(join(work, ORG_ENTITY_GEO_PIN), "utf8"));
    assert.equal(property.datasets.find((row) => row.dataset_id === "property-resident-snapshot").release_id, "prior-property");
  });
});

test("land linked scratch is removed when a fixture assertion fails", () => {
  for (const prefix of ["land-linked-build", "land-linked-propose", "land-linked-upload"]) {
    let rootPath;
    assert.throws(() => {
      withTempDirSync(prefix, (root) => {
        rootPath = root;
        mkdirSync(join(root, "partial"), { recursive: true });
        writeFileSync(join(root, "partial", "bytes"), "partial");
        assert.fail(`${prefix} fixture assertion failed`);
      });
    }, new RegExp(`${prefix} fixture assertion failed`));
    assert.equal(existsSync(rootPath), false, prefix);
    assert.match(rootPath.split("/").pop(), new RegExp(`^cityscroll-${prefix}-`));
  }
});

test("a data-PR worktree refresh takes precedence over a stale source checkout copy", () => {
  withTempDirSync("retained-pin-worktree", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const pin = "ops/first-class-refresh/lookup-tail-release-pin.json";
    const rel = "site/data/person_votes_lookup.json";
    const stale = "stale september lookup";
    const fresh = JSON.stringify({
      retrieved_at: "2026-12-17T03:30:35.226Z",
      person_count: 51,
      rows: [],
    });
    mkdirSync(join(source, "site/data"), { recursive: true });
    mkdirSync(join(work, "site/data"), { recursive: true });
    mkdirSync(join(work, "ops/first-class-refresh"), { recursive: true });
    writeFileSync(join(source, rel), stale);
    writeFileSync(join(work, rel), fresh);
    writeFileSync(join(source, "site/data/source_contracts.json"), JSON.stringify({
      first_class_artifacts: [{
        id: "official-roll-call-session",
        public_artifact_path: rel,
        vintage_fields: ["retrieved_at"],
      }],
    }));
    const document = {
      datasets: [{
        dataset_id: "person-votes-lookup",
        release_id: "prior-release",
        files: [{ path: rel, sha256: sha256Hex(stale), bytes: Buffer.byteLength(stale) }],
      }],
    };
    writeFileSync(join(work, pin), `${JSON.stringify(document, null, 2)}\n`);
    const calls = [];
    const decision = runRetainedPinPropose({
      sourceRoot: source,
      worktree: work,
      datasets: [{
        artifact_id: "official-roll-call-session",
        dataset_id: "person-votes-lookup",
        pin,
        path: rel,
      }],
      companions: [],
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        calls.push(args);
        assert.equal(args[args.indexOf("--root-dir") + 1], work);
        assert.equal(args[args.indexOf("--observed-at") + 1], "2026-12-17T03:30:35.226Z");
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
          dataset_id: "person-votes-lookup",
          release_id: "fresh-release",
          previous_release_id: "prior-release",
          changed: true,
        }));
        return { status: 0 };
      },
    });
    assert.equal(decision.status, "proposed", JSON.stringify(decision.gaps));
    assert.equal(calls.length, 1);
    const written = JSON.parse(readFileSync(join(work, pin), "utf8"));
    const row = written.datasets.find((entry) => entry.dataset_id === "person-votes-lookup");
    assert.equal(row.release_id, "fresh-release");
    assert.equal(row.files[0].sha256, sha256Hex(fresh));
    assert.equal(row.files[0].bytes, Buffer.byteLength(fresh));
  });
});

test("one retained pin failure leaves the sibling row unchanged", () => {
  const pin = "ops/first-class-refresh/lookup-tail-release-pin.json";
  const priorStaffing = { path: "site/data/staffing_exams.json", sha256: "a".repeat(64), bytes: 4 };
  const priorSibling = { path: "site/data/property_resident_snapshot.json", sha256: "b".repeat(64), bytes: 5 };
  const nextStaffing = { path: priorStaffing.path, sha256: "c".repeat(64), bytes: 6 };
  const pins = {
    [pin]: {
      datasets: [
        { dataset_id: "staffing-exams", release_id: "prior-staffing", files: [priorStaffing] },
        { dataset_id: "property-resident-snapshot", release_id: "prior-property", files: [priorSibling] },
      ],
    },
  };
  const failed = proposeRetainedPinGenerations({
    pins,
    attempts: [
      {
        dataset_id: "staffing-exams",
        pin,
        observed_at: "2026-12-10T00:00:00.000Z",
        files: [nextStaffing],
        publication: { ok: false, reason: "upload_failure", changed: true, previous_release_id: "prior-staffing" },
      },
      {
        dataset_id: "property-resident-snapshot",
        pin,
        observed_at: "2026-12-10T00:00:00.000Z",
        files: [priorSibling],
      },
    ],
  });
  assert.equal(failed.status, "gap");
  assert.deepEqual(failed.gaps, [{ dataset_id: "staffing-exams", reason: "upload_failure" }]);
  assert.equal(failed.pins[pin].datasets.find((row) => row.dataset_id === "staffing-exams").release_id, "prior-staffing");
  assert.equal(failed.pins[pin].datasets.find((row) => row.dataset_id === "property-resident-snapshot").release_id, "prior-property");
  assert.deepEqual(failed.rollbacks, [{ dataset_id: "staffing-exams", release_id: "prior-staffing" }]);

  const mismatched = proposeRetainedPinGenerations({
    pins,
    attempts: [{
      dataset_id: "staffing-exams",
      pin,
      observed_at: "2026-12-10T00:00:00.000Z",
      files: [nextStaffing],
      publication: {
        ok: true,
        changed: true,
        release_id: "next-staffing",
        previous_release_id: "prior-staffing",
        files: [{ ...nextStaffing, sha256: "d".repeat(64) }],
      },
    }],
  });
  assert.equal(mismatched.status, "gap");
  assert.equal(mismatched.gaps[0].reason, "mismatched_digest");
  assert.equal(mismatched.pins[pin].datasets[1].release_id, "prior-property");

  const moved = proposeRetainedPinGenerations({
    pins,
    attempts: [{ dataset_id: "staffing-exams", pin, missing: true, files: [] }],
  });
  assert.equal(moved.gaps[0].reason, "moved_dependency");
  assert.equal(moved.pins[pin].datasets[0].release_id, "prior-staffing");
  assert.equal(moved.pins[pin].datasets[1].release_id, "prior-property");

  const undated = proposeRetainedPinGenerations({
    pins,
    attempts: [{
      dataset_id: "staffing-exams",
      pin,
      observed_at: null,
      files: [nextStaffing],
    }],
  });
  assert.equal(undated.gaps[0].reason, "missing_vintage");
  assert.equal(undated.pins[pin].datasets[0].release_id, "prior-staffing");
});

test("a retained pin upload failure does not call the network for an unchanged sibling", () => {
  withTempDirSync("retained-pin", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const pin = "ops/first-class-refresh/lookup-tail-release-pin.json";
    const staffing = { path: "site/data/staffing_exams.json", sha256: null, bytes: null };
    const sibling = { path: "site/data/property_resident_snapshot.json", sha256: null, bytes: null };
    mkdirSync(join(source, "site/data"), { recursive: true });
    mkdirSync(join(work, "ops/first-class-refresh"), { recursive: true });
    writeFileSync(join(source, staffing.path), "next-exams");
    writeFileSync(join(source, sibling.path), "same-property");
    staffing.bytes = Buffer.byteLength("next-exams");
    sibling.bytes = Buffer.byteLength("same-property");
    staffing.sha256 = sha256Hex("next-exams");
    sibling.sha256 = sha256Hex("same-property");
    const priorStaffingSha = "a".repeat(64);
    const document = {
      datasets: [
        { dataset_id: "staffing-exams", release_id: "prior-staffing", files: [{ ...staffing, sha256: priorStaffingSha }] },
        { dataset_id: "property-resident-snapshot", release_id: "prior-property", files: [{ ...sibling }] },
        { dataset_id: "ulurp-recommendations-lookup", release_id: "keep-ulurp", files: [{ path: "site/data/ulurp.json", sha256: "e".repeat(64), bytes: 1 }] },
      ],
    };
    const original = `${JSON.stringify(document, null, 2)}\n`;
    writeFileSync(join(work, pin), original);
    const calls = [];
    const decision = runRetainedPinPropose({
      sourceRoot: source,
      worktree: work,
      datasets: [
        { artifact_id: "staffing-exams", dataset_id: "staffing-exams", pin },
        { artifact_id: "property-resident", dataset_id: "property-resident-snapshot", pin },
      ],
      companions: [],
      vintages: { "staffing-exams": "2026-12-10T00:00:00.000Z", "property-resident": "2026-12-10T00:00:00.000Z" },
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        calls.push(args);
        if (args.includes("--rollback")) return { status: 0 };
        const datasetId = args[args.indexOf("--dataset") + 1];
        assert.equal(datasetId, "staffing-exams");
        assert.equal(args[args.indexOf("--observed-at") + 1], "2026-12-10T00:00:00.000Z");
        return { status: 1 };
      },
    });
    assert.equal(decision.status, "gap");
    assert.deepEqual(calls.map((args) => args[args.indexOf("--dataset") + 1]), ["staffing-exams"]);
    const written = readFileSync(join(work, pin), "utf8");
    assert.equal(written, original);
    const parsed = JSON.parse(written);
    assert.equal(parsed.datasets.find((row) => row.dataset_id === "property-resident-snapshot").release_id, "prior-property");
    assert.equal(parsed.datasets.find((row) => row.dataset_id === "ulurp-recommendations-lookup").release_id, "keep-ulurp");
    const absentCalls = [];
    const withHistory = {
      datasets: [
        {
          dataset_id: "staffing-exams",
          release_id: "prior-staffing",
          files: [
            { ...staffing, sha256: priorStaffingSha },
            { path: "site/data/staffing_exams_history.json", sha256: "f".repeat(64), bytes: 2 },
          ],
        },
      ],
    };
    writeFileSync(join(work, pin), `${JSON.stringify(withHistory, null, 2)}\n`);
    const kept = runRetainedPinPropose({
      sourceRoot: source,
      worktree: work,
      datasets: [{ artifact_id: "staffing-exams", dataset_id: "staffing-exams", pin, path: staffing.path }],
      companions: [],
      vintages: { "staffing-exams": "2026-12-10T00:00:00.000Z" },
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        absentCalls.push(args);
        return { status: 0 };
      },
    });
    assert.equal(kept.status, "unchanged");
    assert.deepEqual(absentCalls, []);
    const spliced = splicePinDataset(original, "staffing-exams", {
      dataset_id: "staffing-exams",
      release_id: "next-staffing",
      files: [staffing],
    });
    assert.match(spliced, /"release_id":"next-staffing"/);
    assert.match(spliced, /"release_id": "prior-property"/);
    assert.match(spliced, /"release_id": "keep-ulurp"/);
    // Repeated splice and updatePinText on a compact row left by splicePinDataset must still match.
    const splicedAgain = splicePinDataset(spliced, "staffing-exams", {
      dataset_id: "staffing-exams",
      release_id: "retry-staffing",
      files: [{ ...staffing, sha256: "e".repeat(64), bytes: 42 }],
    });
    assert.ok(splicedAgain, "splicePinDataset must locate a previously spliced compact row");
    assert.match(splicedAgain, /"release_id":"retry-staffing"/);
    assert.match(splicedAgain, /"release_id": "prior-property"/);
    assert.match(splicedAgain, /"release_id": "keep-ulurp"/);
    const updatedCompact = updatePinText(splicedAgain, "staffing-exams", {
      release_id: "updated-staffing",
      sha256: "d".repeat(64),
      bytes: 99,
    });
    assert.ok(updatedCompact, "updatePinText must locate and update a compact row");
    const parsedCompact = JSON.parse(updatedCompact).datasets.find((row) => row.dataset_id === "staffing-exams");
    assert.equal(parsedCompact.release_id, "updated-staffing");
    assert.equal(parsedCompact.files[0].sha256, "d".repeat(64));
    assert.equal(parsedCompact.files[0].bytes, 99);
  });
});

test("the real lookup-tail pin advances staffing exams and its source snapshots together", () => {
  const pin = LOOKUP_TAIL_PIN;
  const rows = RETAINED_PIN_DATASETS.filter((row) => row.artifact_id === "staffing-exams");
  assert.deepEqual(rows.map((row) => row.dataset_id).sort(), ["exam-sources", "staffing-exams"]);
  withTempDirSync("staffing-pin-advance", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const pinDir = join(work, "ops/first-class-refresh");
    mkdirSync(pinDir, { recursive: true });
    const realPinText = readFileSync(join(ROOT, pin), "utf8");
    const realPin = JSON.parse(realPinText);
    writeFileSync(join(work, pin), realPinText);
    const touched = realPin.datasets.filter((row) => ["staffing-exams", "exam-sources"].includes(row.dataset_id));
    assert.deepEqual(touched.map((row) => row.dataset_id).sort(), ["exam-sources", "staffing-exams"]);
    const expectedFiles = new Map();
    for (const dataset of touched) {
      for (const file of dataset.files) {
        const fresh = `${dataset.dataset_id}:${file.path}:2026-12-19\n`;
        mkdirSync(dirname(join(work, file.path)), { recursive: true });
        mkdirSync(dirname(join(source, file.path)), { recursive: true });
        writeFileSync(join(work, file.path), fresh);
        writeFileSync(join(source, file.path), "stale retained bytes\n");
        expectedFiles.set(`${dataset.dataset_id}:${file.path}`, sha256Hex(fresh));
      }
    }
    const calls = [];
    const decision = runRetainedPinPropose({
      sourceRoot: source,
      worktree: work,
      datasets: rows,
      companions: [],
      vintages: { "staffing-exams": "2026-12-19T00:00:00.000Z" },
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        calls.push(args);
        const datasetId = args[args.indexOf("--dataset") + 1];
        assert.equal(args[args.indexOf("--observed-at") + 1], "2026-12-19T00:00:00.000Z");
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
          dataset_id: datasetId,
          release_id: `20261219T000000Z-${datasetId}`,
          previous_release_id: "prior-release",
          changed: true,
        }));
        return { status: 0 };
      },
    });
    assert.equal(decision.status, "proposed", JSON.stringify(decision.gaps));
    assert.deepEqual(calls.map((args) => args[args.indexOf("--dataset") + 1]).sort(), ["exam-sources", "staffing-exams"]);
    const updated = JSON.parse(readFileSync(join(work, pin), "utf8"));
    for (const dataset of touched) {
      const row = updated.datasets.find((entry) => entry.dataset_id === dataset.dataset_id);
      assert.equal(row.release_id, `20261219T000000Z-${dataset.dataset_id}`);
      for (const file of row.files) {
        assert.equal(file.sha256, expectedFiles.get(`${dataset.dataset_id}:${file.path}`));
        assert.equal(file.bytes, Buffer.byteLength(`${dataset.dataset_id}:${file.path}:2026-12-19\n`));
      }
    }
  });
});

test("a failed consumer check leaves the worktree on the retained generation, sources and geometry included", () => {
  withTempDirSync("land-linked-check-gap", (root) => {
    const source = join(root, "source");
    const work = join(root, "work");
    const sample = generation();
    for (const [rel, text] of [
      [LAND_DEFAULT_PATH, sample.defaultsText],
      [ZAP_PROJECTS_PATH, sample.zapProjectsText],
      [ZAP_BBL_PATH, sample.zapBblText],
      [LAND_CATALOG_PATH, sample.catalogText],
    ]) {
      const file = join(source, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    for (const [rel, pin] of Object.entries(pins())) {
      const file = join(work, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
    }
    // The worktree holds the retained generation: the pinned sources and the
    // tracked map files derived from them.
    const RECEIPT = "site/data/land_project_map_points_receipt.json";
    const KEPT_GEOMETRY = "site/data/land-project-geometry/3d.json";
    const NEW_GEOMETRY = "site/data/land-project-geometry/ff.json";
    const retained = new Map([
      [LAND_DEFAULT_PATH, "old-defaults"],
      [ZAP_PROJECTS_PATH, `pinned:prior:${ZAP_PROJECTS_PATH}`],
      [ZAP_BBL_PATH, `pinned:prior:${ZAP_BBL_PATH}`],
      [LAND_CATALOG_PATH, `pinned:prior:${LAND_CATALOG_PATH}`],
      [RECEIPT, "retained-receipt"],
      [KEPT_GEOMETRY, "retained-geometry"],
    ]);
    for (const [rel, text] of retained) {
      mkdirSync(dirname(join(work, rel)), { recursive: true });
      // The cohort built the new sources in this checkout before the proposal.
      writeFileSync(join(work, rel), text.startsWith("pinned:") ? `built:${rel}` : text);
    }
    const pinBytes = Object.keys(pins()).map((rel) => [rel, readFileSync(join(work, rel), "utf8")]);
    const rollbacks = [];
    const decision = runLandLinkedPropose({
      sourceRoot: source,
      worktree: work,
      env: { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket" },
      spawn(_executable, args) {
        if (args.includes("--rollback")) {
          rollbacks.push(args[args.indexOf("--rollback") + 1]);
          return { status: 0 };
        }
        const datasetFlag = args.indexOf("--dataset");
        if (datasetFlag !== -1) {
          const datasetId = args[datasetFlag + 1];
          writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({
            dataset_id: datasetId, release_id: `next-${datasetId}`, changed: true,
          }));
          return { status: 0 };
        }
        const tool = String(args[0]);
        // Verification hydrates the proposed sources and derives the map from them.
        if (tool.endsWith("tools/hydrate_r2_inputs.mjs")) {
          // The hydrator stages whatever generation the pins name right now.
          const catalog = JSON.parse(readFileSync(join(work, LOOKUP_TAIL_PIN), "utf8")).datasets
            .find((row) => row.dataset_id === "land-project-catalog").release_id;
          const generationName = catalog.startsWith("prior") ? "prior" : "next";
          for (const rel of [ZAP_PROJECTS_PATH, ZAP_BBL_PATH, LAND_CATALOG_PATH]) writeFileSync(join(work, rel), `pinned:${generationName}:${rel}`);
        }
        if (tool.endsWith("tools/build_land_project_map_points.mjs") && !args.includes("--check")) {
          writeFileSync(join(work, RECEIPT), "fresh-receipt");
          writeFileSync(join(work, KEPT_GEOMETRY), "fresh-geometry");
          writeFileSync(join(work, NEW_GEOMETRY), "fresh-new-geometry");
        }
        if (tool.endsWith("tools/build_keyword_search_index.mjs")) return { status: 1 };
        return { status: 0 };
      },
    });
    assert.equal(decision.status, "gap");
    assert.equal(decision.retained_sources, "hydrated");
    assert.match(decision.gaps[0].reason, /check_failed:tools\/build_keyword_search_index\.mjs/);
    assert.equal(rollbacks.length, LAND_LINKED_DATASETS.length);
    for (const [rel, text] of retained) assert.equal(readFileSync(join(work, rel), "utf8"), text, rel);
    assert.equal(existsSync(join(work, NEW_GEOMETRY)), false, "geometry from the unpublished generation must not stay");
    for (const [rel, text] of pinBytes) assert.equal(readFileSync(join(work, rel), "utf8"), text, rel);
  });
});
