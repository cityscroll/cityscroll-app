import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  PIN_SCHEMA,
  contractsAwardsOverlayPath,
  hydrateContractsAwardsRelease,
  publicDataPath,
} from "../tools/hydrate_contracts_awards_release.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const SAMPLE_PATH = "site/data/analytics_payments.json";

function digestOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pinFor(bytes, path = SAMPLE_PATH) {
  return {
    schema: PIN_SCHEMA,
    origin: "https://cityscroll.org",
    datasets: [{
      dataset_id: "analytics-payments",
      release_id: "20261210T122154Z-663fd5caaa0f",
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
  assert.equal(publicDataPath(SAMPLE_PATH), "/data/analytics_payments.json");
  assert.throws(() => publicDataPath("site/data/../secrets.json"), /refusing contracts-awards path/);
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
    await withTempDir("contracts-awards-hydrate", async (root) => {
      const receipt = await hydrateContractsAwardsRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.mode, "pin");
      assert.equal(receipt.sources.object, 1);
      assert.equal(readFileSync(join(root, SAMPLE_PATH)).toString(), body.toString());
      assert.equal(
        readFileSync(join(root, ".artifacts/contracts-awards-release-baseline", SAMPLE_PATH)).toString(),
        body.toString(),
      );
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
    assert.equal(request.url, "/data/analytics_payments.json");
    response.writeHead(200, r2Headers("analytics-payments@20261210T122154Z-663fd5caaa0f"));
    response.end(body);
  });
  try {
    await withTempDir("contracts-awards-hydrate", async (root) => {
      const receipt = await hydrateContractsAwardsRelease({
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
      "x-cityscroll-data-release": "analytics-payments@20261210T122154Z-663fd5caaa0f",
    });
    response.end(body);
  });
  try {
    await withTempDir("contracts-awards-group-head", async (root) => {
      const receipt = await hydrateContractsAwardsRelease({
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

test("channel bytes that are not the pinned release are refused", async () => {
  const body = Buffer.from('{"schema":"channel"}\n');
  const cases = [
    { headers: { "x-cityscroll-data-plane": "pages", "x-cityscroll-data-release": "analytics-payments@20261210T122154Z-663fd5caaa0f" }, body, message: /not served by the data plane/ },
    { headers: r2Headers("analytics-payments@other"), body, message: /does not match pin/ },
    { headers: r2Headers("analytics-payments@20261210T122154Z-663fd5caaa0f"), body: Buffer.from("nope"), message: /do not match the pin/ },
  ];
  await withTempDir("contracts-awards-hydrate", async (root) => {
    for (const item of cases) {
      const server = await withServer((request, response) => {
        if (request.url.startsWith("/data/objects/")) {
          response.writeHead(404);
          response.end();
          return;
        }
        response.writeHead(200, item.headers);
        response.end(item.body);
      });
      try {
        await assert.rejects(
          () => hydrateContractsAwardsRelease({
            root,
            pinPath: writePin(root, pinFor(body)),
            origin: server.origin,
            disposableTree: true,
          }),
          item.message,
        );
      } finally {
        await server.close();
      }
    }
  });
});

test("a checkout that already matches the pin does not download", async () => {
  const body = Buffer.from('{"schema":"local"}\n');
  await withTempDir("contracts-awards-hydrate", async (root) => {
    mkdirSync(join(root, "site/data"), { recursive: true });
    writeFileSync(join(root, SAMPLE_PATH), body);
    const receipt = await hydrateContractsAwardsRelease({
      root,
      pinPath: writePin(root, pinFor(body)),
      disposableTree: true,
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.sources.local, 1);
    assert.equal(readFileSync(join(root, ".artifacts/contracts-awards-release-baseline", SAMPLE_PATH)).toString(), body.toString());
  });
});

test("fixture mode copies the compact tree and does not use the network", async () => {
  await withTempDir("contracts-awards-hydrate", async (root) => {
    const receipt = await hydrateContractsAwardsRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/contracts-awards"),
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    assert.equal(receipt.file_count, 4);
    assert.equal(receipt.sources.fixtures, 4);
    const manifest = JSON.parse(readFileSync(join(root, "site/data/analytics_registered_contracts.json"), "utf8"));
    assert.equal(manifest.fixture, true);
  });
});

test("hydration refuses to replace a checkout unless the tree is disposable", async () => {
  await withTempDir("contracts-awards-hydrate", async (root) => {
    await assert.rejects(
      () => hydrateContractsAwardsRelease({ root, pinPath: "pin.json" }),
      /--disposable-tree/,
    );
  });
  const run = spawnSync(process.execPath, ["tools/hydrate_contracts_awards_release.mjs"], { cwd: REPO, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--disposable-tree/);
});

test("the committed pin records the verified contracts and awards releases", () => {
  const pin = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/contracts-awards-release-pin.json"), "utf8"));
  assert.equal(pin.schema, PIN_SCHEMA);
  assert.equal(pin.origin, "https://cityscroll.org");
  assert.deepEqual(pin.datasets.map((dataset) => dataset.dataset_id), [
    "analytics-registered-contracts",
    "procurement-spine-sources",
    "ocp-awards-warehouse-lookup",
    "analytics-payments",
  ]);
  assert.equal(pin.datasets.reduce((sum, dataset) => sum + dataset.files.length, 0), 7);
  const file = (datasetId, path) => pin.datasets.find((dataset) => dataset.dataset_id === datasetId).files.find((entry) => entry.path === path);
  assert.deepEqual(file("analytics-registered-contracts", "site/data/analytics_registered_contracts.json"), {
    path: "site/data/analytics_registered_contracts.json",
    sha256: "d323e4d8379c21cf3e665ea5d7f3b08279eb4876dbac8383f63f133e03199827",
    bytes: 2803,
  });
  assert.equal(file("analytics-registered-contracts", "site/data/analytics_registered_contracts/shard-000.json").sha256, "f66b63c708291cd92e15521ad91bde060060faa6265bed2114b7551c8c7b6e35");
  assert.equal(file("analytics-registered-contracts", "site/data/analytics_registered_contracts/shard-001.json").sha256, "c6ea6f776cf2152a0ebb3c5528d877a806baee7d11fe264b00ec237b06f0a43f");
  assert.equal(file("analytics-registered-contracts", "site/data/analytics_registered_contracts/shard-002.json").sha256, "39e281edc18ab4ceba32c9eccd42ad6f24b889524f5d2d131a86e8da8f3d45b4");
  assert.equal(file("procurement-spine-sources", "site/data/procurement_spine_sources.json").sha256, "d642fa20d9d27eb186a75e4c7968cac5d3d242b537651dde81992584a75e1f55");
  assert.equal(file("ocp-awards-warehouse-lookup", "site/data/ocp_awards_warehouse_lookup.json").sha256, "dfd84da7f3a55ff24394b6852ceef5cfec31e446a21fe254b928ecceb8a51cb1");
  assert.deepEqual(file("analytics-payments", "site/data/analytics_payments.json"), {
    path: "site/data/analytics_payments.json",
    sha256: "fa5e0c26ffbc64076dbe69128f09bd69aec91b3e0241bd3b225c6feff9445e28",
    bytes: 8729634,
  });
  const payments = pin.datasets.find((dataset) => dataset.dataset_id === "analytics-payments");
  assert.equal(payments.release_id, "20261210T122154Z-663fd5caaa0f");
  for (const dataset of pin.datasets) {
    const pattern = ["procurement-spine-sources", "ocp-awards-warehouse-lookup", "analytics-payments"].includes(dataset.dataset_id)
      ? /^\d{8}T\d{6}Z-[a-f0-9]{12}$/
      : /^objects-[a-f0-9]{12}$/;
    assert.match(dataset.release_id, pattern);
  }
  const registry = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  assert.deepEqual(Object.keys(registry.release_groups), ["procurement"]);
  for (const id of pin.datasets.map((dataset) => dataset.dataset_id)) {
    const entry = registry.datasets.find((dataset) => dataset.dataset_id === id);
    assert.equal(entry.git_commit, false, id);
    assert.ok((entry.owner_files || []).length > 0, id);
  }
});

test("a built site overlay receives the hydrated cohort and nothing else", async () => {
  await withTempDir("contracts-awards-overlay", async (root) => {
    const siteDir = join(root, "_site");
    mkdirSync(siteDir);
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><title>site</title>\n");
    const receipt = await hydrateContractsAwardsRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/contracts-awards"),
      overlaySiteDir: "_site",
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    const overlaid = readFileSync(join(siteDir, "data/analytics_payments.json"), "utf8");
    assert.match(overlaid, /"fixture": true/);
    assert.equal(readFileSync(join(root, SAMPLE_PATH), "utf8"), overlaid);
    assert.equal(contractsAwardsOverlayPath(siteDir, "site/data/procurement_spine_sources.json"), join(siteDir, "data/procurement_spine_sources.json"));
    assert.throws(() => contractsAwardsOverlayPath(siteDir, "site/data/../secret.json"), /refusing contracts-awards path/);
    assert.equal(readFileSync(join(siteDir, "index.html"), "utf8").includes("site"), true);
  });
});

test("builds and the hosted refresh hydrate the pin after meetings and before procurement", () => {
  const build = readFileSync(join(REPO, "tools/build_cloudflare_pages.mjs"), "utf8");
  const meetingsAt = build.indexOf('runNode(sourceDir, "hydrate_meetings_release.mjs"');
  const contractsAt = build.indexOf('runNode(sourceDir, "hydrate_contracts_awards_release.mjs"');
  const procurementAt = build.indexOf('runNode(sourceDir, "hydrate_procurement_release.mjs"');
  assert.ok(meetingsAt > 0 && contractsAt > meetingsAt && procurementAt > contractsAt);
  const workflow = readFileSync(join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  const refreshMeetings = workflow.indexOf("node tools/hydrate_meetings_release.mjs --disposable-tree");
  const refreshContracts = workflow.indexOf("node tools/hydrate_contracts_awards_release.mjs --disposable-tree");
  const refreshProcurement = workflow.indexOf("node tools/hydrate_procurement_release.mjs --group-id head --disposable-tree");
  const acquireAt = workflow.indexOf('node tools/first_class_refresh.mjs "$mode"');
  assert.ok(refreshMeetings > 0 && refreshMeetings < refreshContracts && refreshContracts < refreshProcurement && refreshProcurement < acquireAt);
});

test("the shared procurement read model is rebuilt only after the pin is restored", () => {
  function assertPinBefore(text, pinMarker, modelMarker, label) {
    let from = 0;
    let seen = 0;
    while (true) {
      const modelAt = text.indexOf(modelMarker, from);
      if (modelAt < 0) break;
      const pinAt = text.lastIndexOf(pinMarker, modelAt);
      assert.ok(pinAt >= from, `${label} restores the pin before read-model step ${seen + 1}`);
      from = modelAt + modelMarker.length;
      seen += 1;
    }
    assert.ok(seen > 0, `${label} builds the shared procurement read model`);
  }

  const actionPin = "ensure-contracts-awards-release";
  const actionModel = "ensure-procurement-read-model";
  for (const rel of [
    ".github/workflows/ci.yml",
    ".github/workflows/deploy-worker.yml",
    ".github/workflows/time-travel.yml",
  ]) {
    assertPinBefore(readFileSync(join(REPO, rel), "utf8"), actionPin, actionModel, rel);
  }

  const siteBuild = readFileSync(join(REPO, ".github/actions/build-site/action.yml"), "utf8");
  assertPinBefore(
    siteBuild,
    "hydrate_contracts_awards_release.mjs",
    "Cache deterministic shared procurement read model",
    "build-site",
  );
  const prep = readFileSync(join(REPO, "tools/prepare_functional_site.sh"), "utf8");
  assertPinBefore(prep, "hydrate_contracts_awards_release.mjs", "build_shared_procurement_read_model.mjs", "prepare_functional_site");
  const flywheel = readFileSync(join(REPO, ".github/workflows/multi-flywheel.yml"), "utf8");
  assertPinBefore(flywheel, "hydrate_contracts_awards_release.mjs", "node --test", "multi-flywheel");

  const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
  const functional = ci.slice(ci.indexOf("  required-functional-shard:"), ci.indexOf("  required-functional:"));
  assert.match(functional, /matrix\.shard == 'procurement-history' \|\| matrix\.shard == 'near-search'/);
});
