import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  PIN_SCHEMA,
  hydrateLookupTailRelease,
  lookupTailOverlayPath,
  publicDataPath,
} from "../tools/hydrate_lookup_tail_release.mjs";
import { HOLD_PINNED_OUTPUTS } from "../tools/lib/gated_release_outputs.mjs";
import { buildCheckReceipt, verifyFromCheckReceipt } from "../tools/lib/generated_artifact_check_receipt.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const SAMPLE_PATH = "site/data/process_conformance_lookup.json";

function digestOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pinFor(bytes, path = SAMPLE_PATH) {
  return {
    schema: PIN_SCHEMA,
    origin: "https://cityscroll.org",
    datasets: [{
      dataset_id: "process-conformance-lookup",
      release_id: "20261213T160000Z-abcdef012345",
      files: [{ path, sha256: digestOf(bytes), bytes: bytes.length }],
    }],
  };
}

function writePin(root, pin) {
  const path = join(root, "pin.json");
  writeFileSync(path, `${JSON.stringify(pin)}\n`);
  return path;
}

async function withServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function r2Headers(release) {
  return {
    "content-type": "application/json",
    "x-cityscroll-data-plane": "r2",
    "x-cityscroll-data-release": release,
  };
}

test("public data paths drop the site prefix and reject traversal", () => {
  assert.equal(publicDataPath(SAMPLE_PATH), "/data/process_conformance_lookup.json");
  assert.throws(() => publicDataPath("site/data/../secrets.json"), /refusing lookup-tail path/);
});

test("object reads satisfy the pin without touching the channel path", async () => {
  const body = Buffer.from('{"schema":"pinned"}\n');
  const seen = [];
  const server = await withServer((request, response) => {
    seen.push(request.url);
    if (request.url === `/data/objects/${digestOf(body)}`) {
      response.writeHead(200, r2Headers("ignored"));
      response.end(body);
      return;
    }
    response.writeHead(500);
    response.end("path should not be read");
  });
  try {
    await withTempDir("lookup-tail-hydrate", async (root) => {
      const receipt = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.mode, "pin");
      assert.equal(receipt.sources.object, 1);
      assert.equal(readFileSync(join(root, SAMPLE_PATH)).toString(), body.toString());
      assert.deepEqual(seen, [`/data/objects/${digestOf(body)}`]);
    });
  } finally {
    await server.close();
  }
});

test("a missing object falls back to the channel path and checks the release", async () => {
  const body = Buffer.from('{"schema":"channel"}\n');
  const server = await withServer((request, response) => {
    if (request.url.startsWith("/data/objects/")) {
      response.writeHead(404);
      response.end("missing");
      return;
    }
    assert.equal(request.url, "/data/process_conformance_lookup.json");
    response.writeHead(200, r2Headers("process-conformance-lookup@20261213T160000Z-abcdef012345"));
    response.end(body);
  });
  try {
    await withTempDir("lookup-tail-hydrate", async (root) => {
      const receipt = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.sources.path, 1);
      assert.equal(readFileSync(join(root, SAMPLE_PATH)).toString(), body.toString());
    });
  } finally {
    await server.close();
  }
});

test("r2-group-head plane is accepted on channel fallback", async () => {
  const body = Buffer.from('{"schema":"group-head"}\n');
  const server = await withServer((request, response) => {
    if (request.url.startsWith("/data/objects/")) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, {
      "x-cityscroll-data-plane": "r2-group-head",
      "x-cityscroll-data-release": "process-conformance-lookup@20261213T160000Z-abcdef012345",
    });
    response.end(body);
  });
  try {
    await withTempDir("lookup-tail-group-head", async (root) => {
      const receipt = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.sources.path, 1);
    });
  } finally {
    await server.close();
  }
});

test("a non-R2 response is refused", async () => {
  const body = Buffer.from('{"schema":"pages"}\n');
  const server = await withServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json", "x-cityscroll-data-plane": "pages" });
    response.end(body);
  });
  try {
    await withTempDir("lookup-tail-hydrate", async (root) => {
      await assert.rejects(
        () => hydrateLookupTailRelease({
          root,
          pinPath: writePin(root, pinFor(body)),
          origin: server.origin,
          disposableTree: true,
        }),
        /not served by the data plane/,
      );
    });
  } finally {
    await server.close();
  }
});

// The pin names the notice-subject buckets at one release, which can be older
// than the build's inputs. A site build rewrites them from those inputs, and a cached read
// model arrives with those rewritten bytes and the receipt that lists them.
// Hydrating the release over them made the receipt check fail on every build.
test("a generator's receipted output survives hydration and its receipt check stays current", async () => {
  const bucket = "site/data/notice_procurement_subjects/bucket-00.json";
  const released = Buffer.from('{"generated_at":"2026-12-10"}\n');
  const generated = '{"generated_at":"2026-12-19"}\n';
  const receiptPath = ".artifacts/procurement-read-model-check.json";
  const generator = { generator: "tools/build.mjs", generatorFingerprint: "f".repeat(64), inputs: {} };
  const requests = [];
  const server = await withServer((request, response) => {
    requests.push(request.url);
    response.writeHead(200, r2Headers("ignored"));
    response.end(released);
  });
  const pin = pinFor(released, bucket);
  const restoreCache = (root) => {
    mkdirSync(join(root, "site/data/notice_procurement_subjects"), { recursive: true });
    mkdirSync(join(root, ".artifacts"), { recursive: true });
    writeFileSync(join(root, bucket), generated);
    const receipt = buildCheckReceipt({
      ...generator,
      groups: [{ artifactLabel: "stale bucket", shardLabel: null, shardDir: null, expectedNames: null, outputs: [[bucket, generated]] }],
    });
    writeFileSync(join(root, receiptPath), `${JSON.stringify(receipt)}\n`);
    return receipt;
  };
  try {
    await withTempDir("lookup-tail-keep-generated", async (root) => {
      const receipt = restoreCache(root);
      const hydration = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pin),
        origin: server.origin,
        disposableTree: true,
        keepGeneratedReceipt: receiptPath,
      });
      assert.equal(readFileSync(join(root, bucket), "utf8"), generated);
      assert.deepEqual(requests, []);
      assert.equal(hydration.file_count, 0);
      assert.deepEqual(hydration.kept_generated, {
        receipt: receiptPath,
        file_count: 1,
        datasets: [{ dataset_id: "process-conformance-lookup", release_id: "20261213T160000Z-abcdef012345", file_count: 1 }],
      });
      assert.equal(verifyFromCheckReceipt({ receipt, root, ...generator }).current, true);

      // Bytes the receipt does not vouch for are replaced by the release.
      writeFileSync(join(root, bucket), '{"generated_at":"edited"}\n');
      const replaced = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pin),
        origin: server.origin,
        disposableTree: true,
        keepGeneratedReceipt: receiptPath,
      });
      assert.equal(readFileSync(join(root, bucket)).toString(), released.toString());
      assert.equal(replaced.file_count, 1);
      assert.equal(replaced.kept_generated.file_count, 0);
    });

    // Without the option the release replaces the cached bytes, as before.
    await withTempDir("lookup-tail-keep-generated", async (root) => {
      const receipt = restoreCache(root);
      const hydration = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pin),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(readFileSync(join(root, bucket)).toString(), released.toString());
      assert.equal(hydration.kept_generated, undefined);
      assert.equal(verifyFromCheckReceipt({ receipt, root, ...generator }).current, false);
    });

    // A receipt that is missing, or is not a generator check receipt, vouches for nothing.
    await withTempDir("lookup-tail-keep-generated", async (root) => {
      restoreCache(root);
      writeFileSync(join(root, receiptPath), JSON.stringify({ outputs: [{ path: bucket, sha256: digestOf(generated) }] }));
      const hydration = await hydrateLookupTailRelease({
        root,
        pinPath: writePin(root, pin),
        origin: server.origin,
        disposableTree: true,
        keepGeneratedReceipt: receiptPath,
      });
      assert.equal(readFileSync(join(root, bucket)).toString(), released.toString());
      assert.equal(hydration.kept_generated.file_count, 0);
    });
  } finally {
    await server.close();
  }
});

test("kept generator outputs are never copied into a site overlay as release bytes", async () => {
  await withTempDir("lookup-tail-keep-generated", async (root) => {
    await assert.rejects(
      () => hydrateLookupTailRelease({
        root,
        pinPath: "pin.json",
        disposableTree: true,
        keepGeneratedReceipt: ".artifacts/procurement-read-model-check.json",
        overlaySiteDir: "_site",
      }),
      /--keep-generated cannot be combined with --overlay-site-dir/,
    );
  });
});

test("fixtures restore the compact tree without the network", async () => {
  await withTempDir("lookup-tail-hydrate", async (root) => {
    const receipt = await hydrateLookupTailRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/lookup-tail"),
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    assert.equal(receipt.file_count, 2);
    assert.match(readFileSync(join(root, SAMPLE_PATH), "utf8"), /"fixture":\s*true/);
  });
});

test("the hydrator refuses to replace a checkout without --disposable-tree", async () => {
  await withTempDir("lookup-tail-hydrate", async (root) => {
    await assert.rejects(
      () => hydrateLookupTailRelease({ root, pinPath: "pin.json" }),
      /--disposable-tree/,
    );
  });
  const run = spawnSync(process.execPath, ["tools/hydrate_lookup_tail_release.mjs"], { cwd: REPO, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--disposable-tree/);
});

test("the committed pin records the verified lookup-tail releases and keeps the gazetteer in Git", () => {
  const pin = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/lookup-tail-release-pin.json"), "utf8"));
  const registry = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  assert.equal(pin.schema, PIN_SCHEMA);
  assert.equal(pin.origin, "https://cityscroll.org");
  const wave4 = registry.datasets.filter((dataset) => dataset.tier === "wave4");
  assert.deepEqual(
    pin.datasets.map((dataset) => dataset.dataset_id).sort(),
    wave4.map((dataset) => dataset.dataset_id).sort(),
  );
  const pinnedPaths = new Set();
  for (const dataset of pin.datasets) {
    assert.match(dataset.release_id, /^\d{8}T\d{6}Z-[a-f0-9]{12}$/);
    const entry = wave4.find((row) => row.dataset_id === dataset.dataset_id);
    assert.equal(entry.git_commit, false, dataset.dataset_id);
    assert.ok((entry.owner_files || []).length + (entry.served_reader_files || []).length > 0, dataset.dataset_id);
    for (const file of dataset.files) {
      assert.match(file.sha256, /^[a-f0-9]{64}$/);
      assert.equal(file.bytes > 0, true);
      pinnedPaths.add(file.path);
      const covered = entry.paths.some((root) => file.path === root || file.path.startsWith(`${root}/`));
      assert.equal(covered, true, file.path);
    }
  }
  assert.equal(pinnedPaths.has("site/data/neighborhood_gazetteer.json"), false);
  assert.equal(pinnedPaths.has("site/data/source_contracts.json"), false);
  assert.equal(pinnedPaths.has("site/data/process_conformance_lookup.json"), true);
  assert.equal(pinnedPaths.has("site/data/land_project_catalog.json"), true);
  assert.equal(pinnedPaths.has("site/data/notice_procurement_subjects/bucket-00.json"), true);
  const tracked = spawnSync("git", ["-C", REPO, "ls-files", "--", "site/data/neighborhood_gazetteer.json"], { encoding: "utf8" });
  assert.equal(tracked.stdout.trim(), "site/data/neighborhood_gazetteer.json");
});

test("a built site overlay receives the hydrated cohort and nothing else", async () => {
  await withTempDir("lookup-tail-overlay", async (root) => {
    const siteDir = join(root, "_site");
    mkdirSync(siteDir);
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><title>site</title>\n");
    const receipt = await hydrateLookupTailRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/lookup-tail"),
      overlaySiteDir: "_site",
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    const overlaid = readFileSync(join(siteDir, "data/process_conformance_lookup.json"), "utf8");
    assert.match(overlaid, /"fixture":\s*true/);
    assert.equal(lookupTailOverlayPath(siteDir, SAMPLE_PATH), join(siteDir, "data/process_conformance_lookup.json"));
    assert.throws(() => lookupTailOverlayPath(siteDir, "site/data/../secret.json"), /refusing lookup-tail path/);
  });
});

test("rendered-census restores the pinned lookup tail before it opens the cohort", () => {
  const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
  const primary = ci.slice(ci.indexOf("  a11y-rendered-census-primary:\n"), ci.indexOf("  a11y-rendered-census-retry:\n"));
  const retry = ci.slice(ci.indexOf("  a11y-rendered-census-retry:\n"), ci.indexOf("  a11y-routes-focus-primary:\n"));
  for (const body of [primary, retry]) {
    const artifact = body.indexOf("use-site-artifact");
    const restore = body.indexOf("uses: ./.github/actions/ensure-lookup-tail-release");
    const overlay = body.indexOf("overlay-site-dir: _site", restore);
    const run = body.indexOf("tools/run_a11y_ci_shard.sh rendered-census");
    assert.ok(artifact > 0 && restore > artifact && overlay > restore && run > overlay);
  }
});

test("builds hydrate the lookup tail after organization inputs and before geography", () => {
  const build = readFileSync(join(REPO, "tools/build_cloudflare_pages.mjs"), "utf8");
  const orgAt = build.indexOf('runNode(sourceDir, "hydrate_org_entity_geo_release.mjs"');
  const lookupAt = build.indexOf('runNode(sourceDir, "hydrate_lookup_tail_release.mjs"');
  const geographyAt = build.indexOf('runNode(sourceDir, "build_bbl_mappluto_centroids.mjs"');
  assert.ok(orgAt > 0 && lookupAt > orgAt && geographyAt > lookupAt);
  // A build from the committed inputs rewrites the notice-subject buckets, so
  // it keeps a cached read model's copies. Every other build takes the release.
  const lookupArgs = build.slice(build.lastIndexOf("const lookupTailArgs", lookupAt), lookupAt);
  assert.match(
    lookupArgs,
    /if \(!procurementGroup && !refreshResidentSnapshots && process\.env\.CITYSCROLL_HOLD_PINNED_OUTPUTS !== "1"\) \{\n\s+lookupTailArgs\.push\("--keep-generated", "\.artifacts\/procurement-read-model-check\.json"\);/,
  );
  assert.equal(HOLD_PINNED_OUTPUTS, "CITYSCROLL_HOLD_PINNED_OUTPUTS");
  assert.match(build.slice(lookupAt, lookupAt + 80), /hydrate_lookup_tail_release\.mjs", lookupTailArgs\)/);
  assert.match(
    readFileSync(join(REPO, "tools/build_shared_procurement_read_model.mjs"), "utf8"),
    /const CHECK_RECEIPT = new URL\("\.\.\/\.artifacts\/procurement-read-model-check\.json", import\.meta\.url\);/,
  );
  const workflow = readFileSync(join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  const refreshOrg = workflow.indexOf("node tools/hydrate_org_entity_geo_release.mjs --disposable-tree");
  const refreshLookup = workflow.indexOf("node tools/hydrate_lookup_tail_release.mjs --disposable-tree");
  const refreshProcurement = workflow.indexOf("node tools/hydrate_procurement_release.mjs --group-id head --disposable-tree");
  assert.ok(refreshOrg > 0 && refreshOrg < refreshLookup && refreshLookup < refreshProcurement);
});
