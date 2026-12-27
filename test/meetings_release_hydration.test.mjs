import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  PIN_SCHEMA,
  hydrateMeetingsRelease,
  meetingsOverlayPath,
  publicDataPath,
} from "../tools/hydrate_meetings_release.mjs";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import { pinMode } from "../tools/lib/pinned_object_cache.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const REPO = new URL("..", import.meta.url).pathname;

function digestOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pinFor(bytes, path = "site/data/community_board_meeting_index.json") {
  return {
    schema: PIN_SCHEMA,
    origin: "https://cityscroll.org",
    datasets: [{
      dataset_id: "community-board-meeting-index",
      release_id: "20261210T234902Z-d8581942a8df",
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
  assert.equal(publicDataPath("site/data/community_board_meeting_index.json"), "/data/community_board_meeting_index.json");
  assert.throws(() => publicDataPath("site/data/../secrets.json"), /refusing meetings path/);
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
    await withTempDir("meetings-hydrate", async (root) => {
      const receipt = await hydrateMeetingsRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.mode, "pin");
      assert.equal(receipt.sources.object, 1);
      assert.equal(readFileSync(join(root, "site/data/community_board_meeting_index.json")).toString(), body.toString());
      assert.equal(
        readFileSync(join(root, ".artifacts/meetings-release-baseline/site/data/community_board_meeting_index.json")).toString(),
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
    assert.equal(request.url, "/data/community_board_meeting_index.json");
    response.writeHead(200, r2Headers("community-board-meeting-index@20261210T234902Z-d8581942a8df"));
    response.end(body);
  });
  try {
    await withTempDir("meetings-hydrate", async (root) => {
      const receipt = await hydrateMeetingsRelease({
        root,
        pinPath: writePin(root, pinFor(body)),
        origin: server.origin,
        disposableTree: true,
      });
      assert.equal(receipt.sources.path, 1);
      assert.equal(readFileSync(join(root, "site/data/community_board_meeting_index.json")).toString(), body.toString());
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
      "x-cityscroll-data-release": "community-board-meeting-index@20261210T234902Z-d8581942a8df",
    });
    response.end(body);
  });
  try {
    await withTempDir("meetings-group-head", async (root) => {
      const receipt = await hydrateMeetingsRelease({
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
    { headers: { "x-cityscroll-data-plane": "pages", "x-cityscroll-data-release": "community-board-meeting-index@20261210T234902Z-d8581942a8df" }, body, message: /not served by the data plane/ },
    { headers: r2Headers("community-board-meeting-index@other"), body, message: /does not match pin/ },
    { headers: r2Headers("community-board-meeting-index@20261210T234902Z-d8581942a8df"), body: Buffer.from("nope"), message: /do not match the pin/ },
  ];
  await withTempDir("meetings-hydrate", async (root) => {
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
          () => hydrateMeetingsRelease({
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
  await withTempDir("meetings-hydrate", async (root) => {
    mkdirSync(join(root, "site/data"), { recursive: true });
    writeFileSync(join(root, "site/data/community_board_meeting_index.json"), body);
    const receipt = await hydrateMeetingsRelease({
      root,
      pinPath: writePin(root, pinFor(body)),
      disposableTree: true,
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.sources.local, 1);
    assert.equal(readFileSync(join(root, ".artifacts/meetings-release-baseline/site/data/community_board_meeting_index.json")).toString(), body.toString());
  });
});

test("fixture mode copies the compact tree and does not use the network", async () => {
  await withTempDir("meetings-hydrate", async (root) => {
    const receipt = await hydrateMeetingsRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/meetings"),
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    assert.equal(receipt.file_count, 4);
    assert.equal(receipt.sources.fixtures, 4);
    const manifest = JSON.parse(readFileSync(join(root, "site/data/meeting-geography-backfill/manifest.json"), "utf8"));
    assert.equal(manifest.fixture, true);
  });
});

test("hydration refuses to replace a checkout unless the tree is disposable", async () => {
  await withTempDir("meetings-hydrate", async (root) => {
    await assert.rejects(
      () => hydrateMeetingsRelease({ root, pinPath: "pin.json" }),
      /--disposable-tree/,
    );
  });
  const run = spawnSync(process.execPath, ["tools/hydrate_meetings_release.mjs"], { cwd: REPO, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--disposable-tree/);
});

test("the committed pin records the verified meetings releases", () => {
  const pin = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/meetings-release-pin.json"), "utf8"));
  assert.equal(pin.schema, PIN_SCHEMA);
  assert.equal(pin.origin, "https://cityscroll.org");
  assert.deepEqual(pin.datasets.map((dataset) => dataset.dataset_id), [
    "community-board-meeting-index",
    "meeting-geography-backfill",
    "shared-meeting-read-model",
    "community-board-budget-register",
  ]);
  assert.equal(pin.datasets.reduce((sum, dataset) => sum + dataset.files.length, 0), 90);
  const file = (datasetId, path) => pin.datasets.find((dataset) => dataset.dataset_id === datasetId).files.find((entry) => entry.path === path);
  assert.deepEqual(file("community-board-meeting-index", "site/data/community_board_meeting_index.json"), {
    path: "site/data/community_board_meeting_index.json",
    sha256: "44063c334ee61d16e0479cc053757afa3921ef1e7428096e3e7bde4460a2825f",
    bytes: 3625132,
  });
  // The nightly delivery publishes this release again and moves its row, so
  // the row's own value is not fixed here.
  const shared = file("shared-meeting-read-model", "site/data/shared_meeting_read_model.json");
  assert.match(shared.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(shared.bytes) && shared.bytes > 0);
  assert.equal(file("community-board-budget-register", "site/data/community_board_budget_register.json").sha256, "6a2b12135e7d9f73e9c67f04a8ef9d75a67a5993142b0e5d6159a535b26c5474");
  assert.equal(file("meeting-geography-backfill", "site/data/meeting-geography-backfill/manifest.json").sha256, "39079a5e74dd175d43fcab5be07dfbbd3c03db4de1bb79c7ea92b72e261609bc");
  const registry = JSON.parse(readFileSync(join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  assert.deepEqual(Object.keys(registry.release_groups), ["procurement"]);
  for (const id of pin.datasets.map((dataset) => dataset.dataset_id)) {
    assert.equal(registry.datasets.find((dataset) => dataset.dataset_id === id).git_commit, false, id);
  }
});

test("a built site overlay receives the hydrated cohort and nothing else", async () => {
  await withTempDir("meetings-overlay", async (root) => {
    const siteDir = join(root, "_site");
    mkdirSync(siteDir);
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><title>site</title>\n");
    const receipt = await hydrateMeetingsRelease({
      root,
      fixtures: true,
      fixtureRoot: join(REPO, "test/fixtures/meetings"),
      overlaySiteDir: "_site",
      fetchImpl: async () => { throw new Error("network"); },
    });
    assert.equal(receipt.mode, "fixtures");
    const overlaid = readFileSync(join(siteDir, "data/shared_meeting_read_model.json"), "utf8");
    assert.match(overlaid, /"fixture": true/);
    assert.equal(
      readFileSync(join(root, "site/data/shared_meeting_read_model.json"), "utf8"),
      overlaid,
    );
    assert.equal(meetingsOverlayPath(siteDir, "site/data/community_board_budget_register.json"), join(siteDir, "data/community_board_budget_register.json"));
    assert.throws(() => meetingsOverlayPath(siteDir, "site/data/../secret.json"), /refusing meetings path/);
    assert.equal(readFileSync(join(siteDir, "index.html"), "utf8").includes("site"), true);
  });
});

test("routes-focus copies the pinned release onto the site artifact before the browser checks", () => {
  const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
  const primary = ci.slice(ci.indexOf("  a11y-routes-focus-primary:\n"), ci.indexOf("  a11y-routes-focus-retry:\n"));
  const retry = ci.slice(ci.indexOf("  a11y-routes-focus-retry:\n"), ci.indexOf("  reading-level:\n"));
  for (const body of [primary, retry]) {
    const restore = body.indexOf("use-site-artifact");
    const overlay = body.indexOf("overlay-site-dir: _site");
    const run = body.indexOf("tools/run_a11y_ci_shard.sh routes-focus");
    assert.ok(restore > 0 && overlay > restore && run > overlay, body.slice(0, 400));
  }
});

test("builds and the hosted refresh hydrate the pin before they read the trees", () => {
  const build = readFileSync(join(REPO, "tools/build_cloudflare_pages.mjs"), "utf8");
  const meetingsAt = build.indexOf('runNode(sourceDir, "hydrate_meetings_release.mjs"');
  const procurementAt = build.indexOf('runNode(sourceDir, "hydrate_procurement_release.mjs"');
  assert.ok(meetingsAt > 0 && procurementAt > meetingsAt);
  const workflow = readFileSync(join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  const refreshMeetings = workflow.indexOf("node tools/hydrate_meetings_release.mjs --disposable-tree");
  const refreshProcurement = workflow.indexOf("node tools/hydrate_procurement_release.mjs --group-id head --disposable-tree");
  const acquireAt = workflow.indexOf('node tools/first_class_refresh.mjs "$mode"');
  assert.ok(refreshMeetings > 0 && refreshMeetings < refreshProcurement && refreshProcurement < acquireAt);
});

test("a fresh checkout replays verified pins offline and refuses a cold or poisoned cache", async () => {
  await withTempDir("meetings-replay", async (root) => {
    const bytes = Buffer.from("verified");
    const pinPath = writePin(root, pinFor(bytes));
    const cacheDir = join(root, "cache");
    let calls = 0;
    const opts = { root, cacheDir, pinPath, mode: "offline", disposableTree: true, fetchImpl: async () => {
      calls++;
      return new Response(bytes, { headers: r2Headers("ignored") });
    } };
    await assert.rejects(hydrateMeetingsRelease(opts), /seed-pins/);
    assert.equal(calls, 0);
    await hydrateMeetingsRelease({ ...opts, mode: "seed" });
    assert.equal(calls, 1);
    const other = { ...opts, root: join(root, "another") };
    const receipt = await hydrateMeetingsRelease(other);
    assert.equal(receipt.sources.cache, 1);
    assert.deepEqual(readFileSync(join(other.root, pinFor(bytes).datasets[0].files[0].path)), bytes);
    writeFileSync(join(cacheDir, digestOf(bytes)), "tampered");
    await assert.rejects(hydrateMeetingsRelease({ ...opts, root: join(root, "third") }), /seed-pins/);
    assert.equal(calls, 1);
    await hydrateMeetingsRelease({ ...opts, root: join(root, "live"), mode: "live" });
    assert.equal(calls, 2);
  });
});

test("pin mode keeps development offline while production release runs stay live", () => {
  assert.equal(pinMode({}), "offline");
  assert.equal(pinMode({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" }), "offline");
  assert.equal(pinMode({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "merge_group" }), "offline");
  assert.equal(pinMode({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }), "live");
  assert.equal(pinMode({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch" }), "live");
  assert.equal(pinMode({ CITYSCROLL_PIN_MODE: "offline", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }), "offline");
  assert.equal(pinMode({ CITYSCROLL_PIN_MODE: "seed", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }), "seed");
});

test("every offline CI job restores the shared pin cache once before hydration", () => {
  const [workflow] = parseWorkflowText(readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8"));
  assert.equal(workflow.env?.CITYSCROLL_PIN_MODE, "offline");
  const isRestore = (step) => step.uses === "actions/cache/restore@v4"
    && String(step.with?.path || "").split(/\s+/).includes("~/.cache/cityscroll-pins/v1");
  const isHydration = (step) => {
    const uses = String(step.uses || "");
    if (uses.startsWith("./.github/actions/ensure-") || uses === "./.github/actions/build-site"
      || uses === "./.github/actions/use-site-artifact") return true;
    if (typeof step.run !== "string") return false;
    return /tools\/(?:hydrate_[a-z_]+_release|seed_pins|pinned_replay)\.mjs/.test(step.run);
  };
  let checked = 0;
  for (const [id, job] of Object.entries(workflow.jobs || {})) {
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const restores = steps.map((step, index) => ({ step, index })).filter(({ step }) => isRestore(step));
    assert.ok(restores.length <= 1, `${id} restores the pin cache ${restores.length} times`);
    const firstHydration = steps.findIndex(isHydration);
    if (firstHydration === -1) continue;
    checked += 1;
    const restore = restores.length === 1 ? restores[0] : null;
    assert.ok(
      restore && restore.index < firstHydration,
      `${id} must restore the pin cache once before hydrating`,
    );
    const checkout = steps.slice(0, firstHydration).find((step) => String(step.uses || "").startsWith("actions/checkout@"));
    if (checkout?.if) {
      assert.ok(
        String(restore.step.if || "").startsWith(checkout.if),
        `${id} must restore the pin cache under the checkout condition`,
      );
    }
  }
  assert.ok(checked >= 12, `expected offline hydrating jobs, saw ${checked}`);
});

test("scheduled warehouse jobs acquire live pins outside GitHub Actions", () => {
  const runner = spawnSync("python3", ["-c", [
    "import os, sys",
    "sys.path.insert(0, 'ops/dagster/cityscroll_dagster')",
    "from runner import build_refresh_env",
    "os.environ.pop('CITYSCROLL_REFRESH_ENV_FILE', None)",
    "os.environ.pop('CITYSCROLL_PIN_MODE', None)",
    "assert build_refresh_env()['CITYSCROLL_PIN_MODE'] == 'live'",
    "os.environ['CITYSCROLL_PIN_MODE'] = 'offline'",
    "assert build_refresh_env()['CITYSCROLL_PIN_MODE'] == 'offline'",
  ].join("\n")], { cwd: REPO, encoding: "utf8" });
  assert.equal(runner.status, 0, runner.stderr);
  for (const script of ["ops/dagster/warehouse-data-pr.sh", "ops/first-class-refresh/run-warehouse-refresh.sh"]) {
    const text = readFileSync(join(REPO, script), "utf8");
    const mode = text.indexOf('export CITYSCROLL_PIN_MODE="${CITYSCROLL_PIN_MODE:-live}"');
    assert.ok(mode >= 0 && mode < text.indexOf("tools/hydrate_"), script);
  }
});
