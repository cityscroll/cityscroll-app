import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TEST_CLOCK_PIN_ENV, withPinnedClock } from "./helpers/test_clock.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = path.join(ROOT, "warehouse/derived_json_build_manifest.json");

test("derived JSON manifest pins static delivery and a retained source snapshot", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.equal(manifest.schema, "cityscroll.derived_json_build_manifest.v1");
  assert.equal(manifest.delivery.public_tree, "site/data");
  assert.equal(manifest.delivery.mode, "materialized-static");
  assert.equal(manifest.delivery.request_time_source_reads, false);
  assert.equal(manifest.ci_time_budget.seconds, 1200);
  assert.equal(manifest.ci_time_budget.mode, "cold-build");
  assert.ok(manifest.ci_time_budget.seconds >= 1062);
  assert.equal(manifest.ci_time_budget.scope, "derived-json-build-boundary");
  assert.match(manifest.source_snapshot.sha256, /^[a-f0-9]{64}$/);
  assert.ok(manifest.source_snapshot.required_receipts.length >= 4);
  assert.ok(manifest.generated_families.length >= 10);
  assert.equal(
    new Set(manifest.generated_families.map((family) => family.id)).size,
    manifest.generated_families.length,
  );
  for (const family of manifest.generated_families) {
    assert.ok(family.generator);
    assert.ok(family.source_paths.length);
    assert.ok(family.output_paths.length);
  }
});

test("generated families run in an order where every family's inputs are produced before it runs", () => {
  // The boundary regenerates families strictly in array order (tools/derived_json_build_boundary.mjs).
  // A family whose source_paths name another family's output_paths must be listed after that
  // family, or it will build from that family's stale prior output.
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const families = manifest.generated_families;
  const producedAt = new Map();
  families.forEach((family, index) => {
    for (const outputPath of family.output_paths) producedAt.set(outputPath, index);
  });
  families.forEach((family, index) => {
    for (const sourcePath of family.source_paths) {
      const producerIndex = producedAt.get(sourcePath);
      if (producerIndex === undefined) continue;
      assert.ok(
        producerIndex < index,
        `${family.id} (position ${index}) declares ${sourcePath} as a source, but that path is produced by `
          + `${families[producerIndex].id} at position ${producerIndex}, which runs later or the same run; `
          + `move ${family.id} after ${families[producerIndex].id} in generated_families`,
      );
    }
  });
});

test("keyword search boundary tracks the committed sharded output tree", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const family = manifest.generated_families.find(({ id }) => id === "keyword-search");
  assert.ok(family);
  assert.deepEqual(family.output_paths, ["worker/src/data/keyword_search_index_shards"]);
  assert.ok(existsSync(path.join(ROOT, family.output_paths[0])));
  assert.equal(existsSync(path.join(ROOT, "worker/src/data/keyword_search_index.json")), false);
  for (const producer of [
    "site/agency_search_producer.mjs",
    "site/board_search_producer.mjs",
    "site/committee_search_producer.mjs",
    "site/community_board_people_search_producer.mjs",
    "site/exam_search_producer.mjs",
    "site/land_search_producer.mjs",
    "site/meeting_search_producer.mjs",
    "site/parcel_search_producer.mjs",
    "site/people_search_producer.mjs",
    "site/procurement_search_producer.mjs",
    "site/vendor_search_producer.mjs",
  ]) assert.ok(family.source_paths.includes(producer), producer);
});

test("the organization-index boundary hashes the SBS shards declared by the retained manifest", async () => {
  const { runGeneratedFamilies } = await import("../tools/derived_json_build_boundary.mjs");
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const family = manifest.generated_families.find(({ id }) => id === "organization-index");
  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-sbs-shards-"));
  const sbsManifest = "site/data/sbs_certified_businesses.json";
  const shard = "data/sbs_certified_businesses/rows-002.json";
  const extra = "site/data/sbs_certified_businesses/rows-000.json";
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  try {
    for (const source of family.source_paths) write(source, "{}");
    write(sbsManifest, JSON.stringify({ shards: [{ path: shard }] }));
    write(`site/${shard}`, '{"rows":[]}');
    write(extra, '{"rows":[]}');
    write("generator.mjs", "");
    write("out.json", "{}");
    const run = () => runGeneratedFamilies(dir, [{ ...family, generator: "generator.mjs", output_paths: ["out.json"] }])[0];
    const { source_hashes: hashes } = run();
    assert.match(hashes[sbsManifest], /^[a-f0-9]{64}$/);
    assert.match(hashes[`site/${shard}`], /^[a-f0-9]{64}$/);
    assert.equal(hashes[extra], undefined);

    rmSync(path.join(dir, "site", shard));
    assert.throws(run, /rows-002\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pinned family is held at release bytes instead of being rebuilt", async () => {
  const { runFamiliesHoldingPins } = await import("../tools/derived_json_build_boundary.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-hold-pin-"));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  try {
    write("held-gen.mjs", "throw new Error('held family must not run')\n");
    write("open-gen.mjs", "import { writeFileSync } from 'node:fs'; writeFileSync('open-out.json', 'rebuilt\\n');\n");
    write("pinned-out.json", "release\n");
    write("open-out.json", "prior\n");
    write("source.json", "{}\n");
    const held = {
      id: "held-family",
      generator: "held-gen.mjs",
      source_paths: ["source.json"],
      output_paths: ["pinned-out.json"],
    };
    const open = {
      id: "open-family",
      generator: "open-gen.mjs",
      source_paths: ["source.json"],
      output_paths: ["open-out.json"],
    };
    const results = runFamiliesHoldingPins(dir, [held, open], {
      holdPinnedPaths: new Set(["pinned-out.json"]),
    });
    assert.equal(results[0].skip_reason, "pinned_release_held");
    assert.equal(results[0].skipped, true);
    assert.equal(readFileSync(path.join(dir, "pinned-out.json"), "utf8"), "release\n");
    assert.equal(results[1].skipped, false);
    assert.equal(readFileSync(path.join(dir, "open-out.json"), "utf8"), "rebuilt\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("required PR CI catches a stale keyword read model before Worker deployment", () => {
  const workflow = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(workflow, /name: Committed keyword search read-model freshness[\s\S]*?node tools\/build_keyword_search_index\.mjs --check/);
});

test("a mixed-output family hashes pinned outputs when R2-only outputs are absent", async () => {
  const { runGeneratedFamilies } = await import("../tools/derived_json_build_boundary.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-land-r2-"));
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const land = manifest.generated_families.find(({ id }) => id === "land-place-refresh");
  const [membership, evidence, generations] = land.output_paths;
  try {
    const registry = "ops/first-class-refresh/r2-data-plane-datasets.json";
    mkdirSync(path.join(dir, "ops/first-class-refresh"), { recursive: true });
    writeFileSync(path.join(dir, registry), readFileSync(path.join(ROOT, registry)));
    mkdirSync(path.dirname(path.join(dir, membership)), { recursive: true });
    writeFileSync(path.join(dir, membership), "{}");
    writeFileSync(path.join(dir, "generator.mjs"), "");
    const family = { ...land, generator: "generator.mjs", source_paths: [registry] };
    const run = () => runGeneratedFamilies(dir, [family])[0].outputs.map(({ path }) => path);

    assert.deepEqual(run(), [membership]);
    mkdirSync(path.join(dir, evidence));
    writeFileSync(path.join(dir, evidence, "00.json"), "{}");
    assert.deepEqual(run(), [membership, `${evidence}/00.json`]);
    assert.equal(existsSync(path.join(dir, generations)), false);
    rmSync(path.join(dir, membership));
    assert.throws(run, /land_place_membership\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("familyCheckCurrent reports whether a receipt-only probe passes", async () => {
  const { familyCheckCurrent } = await import(path.join(ROOT, "tools/derived_json_build_boundary.mjs"));
  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-check-current-"));
  try {
    writeFileSync(path.join(dir, "ok.mjs"), "process.exit(process.argv.includes('--check') ? 0 : 1);\n");
    writeFileSync(path.join(dir, "bad.mjs"), "process.exit(1);\n");
    assert.equal(familyCheckCurrent(dir, "ok.mjs"), true);
    assert.equal(familyCheckCurrent(dir, "bad.mjs"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only opt-in families may skip, and weak checks still rebuild on changed input or missing receipt", async () => {
  const {
    decideFamilyRebuildAction,
    familyMaySkipWhenCheckCurrent,
    runGeneratedFamilies,
  } = await import(path.join(ROOT, "tools/derived_json_build_boundary.mjs"));
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const procurement = manifest.generated_families.find((family) => family.id === "procurement");
  const address = manifest.generated_families.find((family) => family.id === "address-geography-refresh");
  const board = manifest.generated_families.find((family) => family.id === "board-neighborhood-refresh");
  const land = manifest.generated_families.find((family) => family.id === "land-place-refresh");
  assert.equal(familyMaySkipWhenCheckCurrent(procurement), true);
  assert.equal(familyMaySkipWhenCheckCurrent(address), false);
  assert.equal(familyMaySkipWhenCheckCurrent(board), false);
  assert.equal(familyMaySkipWhenCheckCurrent(land), false);

  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-skip-path-"));
  try {
    mkdirSync(path.join(dir, "out"), { recursive: true });
    writeFileSync(path.join(dir, "input.json"), '{"v":1}\n');
    // Strong check: compares an input digest file written at build time.
    writeFileSync(path.join(dir, "strong.mjs"), `
      import { readFileSync, writeFileSync, existsSync } from "node:fs";
      const input = readFileSync("input.json", "utf8");
      const receipt = "out/strong.receipt";
      const output = "out/strong.json";
      if (process.argv.includes("--check")) {
        if (!existsSync(receipt) || !existsSync(output)) process.exit(1);
        const body = JSON.parse(readFileSync(receipt, "utf8"));
        process.exit(body.input === input ? 0 : 1);
      }
      writeFileSync(output, JSON.stringify({ built: true, input }) + "\\n");
      writeFileSync(receipt, JSON.stringify({ input }) + "\\n");
    `);
    // Weak check: exit 0 even when the receipt is missing (address-geography shape).
    writeFileSync(path.join(dir, "weak.mjs"), `
      import { writeFileSync, existsSync } from "node:fs";
      const output = "out/weak.json";
      if (process.argv.includes("--check")) {
        console.log(existsSync(output) ? "ok weak" : "ok weak: no receipt yet (idle)");
        process.exit(0);
      }
      writeFileSync(output, JSON.stringify({ built: true }) + "\\n");
    `);

    const strongFamily = {
      id: "strong",
      generator: "strong.mjs",
      skip_when_check_current: true,
      source_paths: ["input.json"],
      output_paths: ["out/strong.json"],
    };
    const weakFamily = {
      id: "weak",
      generator: "weak.mjs",
      source_paths: ["input.json"],
      output_paths: ["out/weak.json"],
    };

    // Missing receipt: strong must build; weak check passes but is not skip-eligible → build.
    assert.equal(decideFamilyRebuildAction(strongFamily, dir), "build");
    assert.equal(decideFamilyRebuildAction(weakFamily, dir), "build");
    let results = runGeneratedFamilies(dir, [strongFamily, weakFamily]);
    assert.equal(results.find((row) => row.id === "strong").skipped, false);
    assert.equal(results.find((row) => row.id === "weak").skipped, false);
    assert.ok(existsSync(path.join(dir, "out/strong.json")));
    assert.ok(existsSync(path.join(dir, "out/weak.json")));

    // Current inputs: strong may skip; weak still rebuilds.
    results = runGeneratedFamilies(dir, [strongFamily, weakFamily]);
    assert.equal(results.find((row) => row.id === "strong").skipped, true);
    assert.equal(results.find((row) => row.id === "weak").skipped, false);

    // Changed input: strong must rebuild even though it is skip-eligible.
    writeFileSync(path.join(dir, "input.json"), '{"v":2}\n');
    assert.equal(decideFamilyRebuildAction(strongFamily, dir), "build");
    assert.equal(decideFamilyRebuildAction(weakFamily, dir), "build");
    results = runGeneratedFamilies(dir, [strongFamily, weakFamily]);
    assert.equal(results.find((row) => row.id === "strong").skipped, false);
    assert.equal(results.find((row) => row.id === "weak").skipped, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the retained source snapshot validation fails closed before generation", async () => {
  const pinned = "2026-09-14T00:00:00.000Z";
  await withPinnedClock(pinned, () => {
    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${path.join(ROOT, "test/helpers/test_clock_preload.mjs")}`]
      .filter(Boolean)
      .join(" ");
    const result = spawnSync(process.execPath, [
      path.join(ROOT, "tools/derived_json_build_boundary.mjs"),
      "--source-dir",
      ROOT,
      "--validate-only",
    ], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: nodeOptions, [TEST_CLOCK_PIN_ENV]: pinned },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Derived JSON build boundary valid/);
  });
});

test("payload integrity can inspect the materialized artifact directory", () => {
  const artifact = mkdtempSync(path.join(os.tmpdir(), "cityscroll-pages-"));
  try {
    mkdirSync(path.join(artifact, "data"));
    writeFileSync(path.join(artifact, "index.html"), "<!doctype html><title>CityScroll</title>\n");
    writeFileSync(path.join(artifact, "data", "example.json"), "{}\n");
    const result = spawnSync(process.execPath, [
      path.join(ROOT, "tools/check_public_payload_integrity.mjs"),
      "--site-dir",
      artifact,
    ], { cwd: ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 payload trees/);
  } finally {
    rmSync(artifact, { recursive: true, force: true });
  }
});


test("cold and invalid receipt probes never run the generator's full comparison", async () => {
  const { runGeneratedFamilies } = await import("../tools/derived_json_build_boundary.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-cold-probe-"));
  try {
    writeFileSync(path.join(dir, "input.json"), "first");
    writeFileSync(path.join(dir, "generator.mjs"), `
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      const input = readFileSync("input.json", "utf8");
      const current = existsSync("receipt") && existsSync("output.json")
        && readFileSync("receipt", "utf8") === input
        && readFileSync("output.json", "utf8") === input;
      if (process.argv.includes("--check")) {
        if (current) process.exit(0);
        if (process.argv.includes("--receipt-only")) process.exit(1);
        appendFileSync("calls", "full-comparison\\n");
        process.exit(1);
      }
      appendFileSync("calls", "build\\n");
      writeFileSync("output.json", input);
      writeFileSync("receipt", input);
    `);
    const family = { id: "probe", generator: "generator.mjs", skip_when_check_current: true,
      source_paths: ["input.json"], output_paths: ["output.json"] };
    const run = () => runGeneratedFamilies(dir, [family])[0];
    const calls = () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
    assert.equal(run().skipped, false);
    assert.deepEqual(calls(), ["build"], "cold build must compute exactly once");
    assert.equal(run().skipped, true);
    assert.deepEqual(calls(), ["build"]);
    writeFileSync(path.join(dir, "input.json"), "changed");
    assert.equal(run().skipped, false);
    writeFileSync(path.join(dir, "output.json"), "corrupted");
    assert.equal(run().skipped, false);
    rmSync(path.join(dir, "receipt"));
    assert.equal(run().skipped, false);
    assert.deepEqual(calls(), ["build", "build", "build", "build"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("content-addressed incremental cache skips unchanged families and invalidates on input, helper code, or output drift", async () => {
  const { runGeneratedFamilies } = await import("../tools/derived_json_build_boundary.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "derived-json-incremental-cache-"));
  const cachePath = path.join(dir, ".cache", "derived-cache.json");
  try {
    writeFileSync(path.join(dir, "input.json"), '{"v":1}\n');
    writeFileSync(path.join(dir, "helper.mjs"), 'export const suffix = "a";\n');
    writeFileSync(path.join(dir, "generator.mjs"), `
      import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      import { suffix } from "./helper.mjs";
      if (process.argv.includes("--check")) process.exit(0);
      appendFileSync("calls", "build\\n");
      writeFileSync("output.json", readFileSync("input.json", "utf8") + suffix);
    `);
    const family = {
      id: "cached-family",
      generator: "generator.mjs",
      source_paths: ["input.json"],
      output_paths: ["output.json"],
    };
    const run = () => runGeneratedFamilies(dir, [family], { incrementalCachePath: cachePath })[0];
    const callCount = () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").length;

    // 1. Cold run builds once and populates cache.
    const first = run();
    assert.equal(first.skipped, false);
    assert.equal(callCount(), 1);

    // 2. Unchanged inputs + helper + outputs -> zero-build cache hit.
    const second = run();
    assert.equal(second.skipped, true);
    assert.equal(second.skip_reason, "content_hash_match");
    assert.equal(callCount(), 1);

    // 3. Helper module edit invalidates cache via transitive import hash.
    writeFileSync(path.join(dir, "helper.mjs"), 'export const suffix = "b";\n');
    const afterHelper = run();
    assert.equal(afterHelper.skipped, false);
    assert.equal(callCount(), 2);

    // 4. Input file edit invalidates cache.
    writeFileSync(path.join(dir, "input.json"), '{"v":2}\n');
    const afterInput = run();
    assert.equal(afterInput.skipped, false);
    assert.equal(callCount(), 3);

    // 5. On-disk output drift invalidates cache.
    writeFileSync(path.join(dir, "output.json"), "tampered");
    const afterOutput = run();
    assert.equal(afterOutput.skipped, false);
    assert.equal(callCount(), 4);

    // 6. Steady state again -> cache hit.
    const steady = run();
    assert.equal(steady.skipped, true);
    assert.equal(steady.skip_reason, "content_hash_match");
    assert.equal(callCount(), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every non-R2-retired output_paths entry for check-skippable derived families exists on disk", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const r2 = JSON.parse(readFileSync(path.join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const r2Retired = new Set();
  for (const dataset of r2.datasets || []) {
    if (dataset.git_commit !== false) continue;
    for (const p of dataset.paths || []) r2Retired.add(p.replace(/\/+$/, ""));
  }
  const isR2Retired = (rel) => {
    const clean = rel.replace(/\/+$/, "");
    for (const retired of r2Retired) {
      if (clean === retired || clean.startsWith(`${retired}/`) || retired.startsWith(`${clean}/`)) return true;
    }
    return false;
  };
  const missing = [];
  for (const family of manifest.generated_families) {
    // Families that always rebuild into the Pages workspace or have R2-retired
    // outputs materialize non-committed artifacts during Pages build; purely
    // committed check-skippable families must have every output_paths entry on
    // disk or Deploy Cloudflare Pages fails post-merge with ENOENT.
    if (!family.skip_when_check_current) continue;
    if (family.output_paths.some((outputPath) => isR2Retired(outputPath))) continue;
    for (const outputPath of family.output_paths) {
      if (!existsSync(path.join(ROOT, outputPath))) {
        missing.push(`${family.id}: ${outputPath}`);
      }
    }
  }
  assert.deepEqual(
    missing,
    [],
    `derived_json_build_manifest.json names missing committed output_paths: ${missing.join(", ")}`,
  );
});
