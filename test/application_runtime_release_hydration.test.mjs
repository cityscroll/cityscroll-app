import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  PIN_SCHEMA,
  assertSafeRuntimePath,
  checkServedRuntime,
  hydrateApplicationRuntimeRelease,
  runtimeOverlayPath,
} from "../tools/hydrate_application_runtime_release.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

function digestOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pinFor(bytes, path = "wincitywork/assets/application-runtime/chunks/main-TESTHASH.mjs") {
  return {
    schema: PIN_SCHEMA,
    origin: "https://cityscroll.org",
    bundle_sha256: "a".repeat(64),
    files: [{
      path,
      url: `/${path}`,
      sha256: digestOf(bytes),
      bytes: bytes.length,
    }],
  };
}

test("the runtime hydrator rejects paths that leave the asset prefix", () => {
  assert.equal(
    assertSafeRuntimePath("wincitywork/assets/application-runtime/chunks/main-TESTHASH.mjs"),
    "wincitywork/assets/application-runtime/chunks/main-TESTHASH.mjs",
  );
  assert.throws(() => assertSafeRuntimePath("wincitywork/assets/application-runtime/../secret.mjs"), /refusing application runtime path/);
  assert.throws(() => assertSafeRuntimePath("site/app/main.mjs"), /refusing application runtime path/);
  assert.throws(() => assertSafeRuntimePath("wincitywork/live/app.mjs"), /refusing application runtime path/);
});

test("an overlay path cannot escape the disposable site directory", async () => {
  await withTempDir("runtime-overlay", async (root) => {
    const site = join(root, "_site");
    mkdirSync(site);
    assert.equal(
      runtimeOverlayPath(site, "wincitywork/assets/application-runtime/chunks/main-TESTHASH.mjs"),
      join(site, "wincitywork/assets/application-runtime/chunks/main-TESTHASH.mjs"),
    );
    assert.throws(
      () => runtimeOverlayPath(site, "wincitywork/assets/application-runtime/../../secret.json"),
      /refusing application runtime path/,
    );
  });
});

test("a digest mismatch is rejected and an offline cache is reused without another fetch", async () => {
  await withTempDir("runtime-hydrate", async (root) => {
    const bytes = Buffer.from("compiled-runtime");
    const pin = pinFor(bytes);
    const pinPath = join(root, "pin.json");
    writeFileSync(pinPath, `${JSON.stringify(pin)}\n`);
    const cacheDir = join(root, "cache");
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(bytes);
    };
    await assert.rejects(
      hydrateApplicationRuntimeRelease({
        root, pinPath, disposableTree: true, mode: "offline", cacheDir, fetchImpl,
      }),
      /seed-pins/,
    );
    assert.equal(calls, 0);

    const seeded = await hydrateApplicationRuntimeRelease({
      root, pinPath, disposableTree: true, mode: "seed", cacheDir, fetchImpl,
      overlaySiteDir: "_site",
    });
    assert.equal(calls, 1);
    assert.equal(seeded.sources.seed || seeded.sources.path, 1);
    const placed = readFileSync(join(root, "_site", pin.files[0].path));
    assert.deepEqual(placed, bytes);

    calls = 0;
    const again = await hydrateApplicationRuntimeRelease({
      root: join(root, "second"),
      pinPath,
      disposableTree: true,
      mode: "offline",
      cacheDir,
      fetchImpl,
      overlaySiteDir: "_site",
    });
    assert.equal(calls, 0);
    assert.equal(again.sources.cache, 1);

    const tampered = pinFor(Buffer.from("other-bytes"));
    tampered.files[0].sha256 = pin.files[0].sha256;
    tampered.files[0].bytes = bytes.length;
    const badPin = join(root, "bad.json");
    writeFileSync(badPin, `${JSON.stringify(tampered)}\n`);
    await assert.rejects(
      hydrateApplicationRuntimeRelease({
        root: join(root, "bad"),
        pinPath: badPin,
        disposableTree: true,
        mode: "live",
        cacheDir,
        fetchImpl: async () => new Response(Buffer.from("other-bytes")),
        overlaySiteDir: "_site",
      }),
      /do not match the pin/,
    );
  });
});

const CHUNKS = "wincitywork/assets/application-runtime/chunks";
const MANIFEST = "wincitywork/assets/application-runtime/manifest.json";

function builtPin(files) {
  return {
    schema: PIN_SCHEMA,
    origin: "https://cityscroll.org",
    bundle_sha256: "a".repeat(64),
    files: files.map(([path, body]) => ({
      path, url: `/${path}`, sha256: digestOf(body), bytes: Buffer.byteLength(body),
    })),
  };
}

function siteServing(files, calls = []) {
  return async (url) => {
    const path = new URL(url).pathname.slice(1);
    calls.push(path);
    return files[path] === undefined ? new Response("", { status: 404 }) : new Response(files[path]);
  };
}

const PINNED = [
  [`${CHUNKS}/main-AAAA1111.mjs`, "main one"],
  [`${CHUNKS}/chunk-core-BBBB2222.mjs`, "core one"],
];

test("a newer build that still serves the pinned chunks passes", async () => {
  const calls = [];
  const result = await checkServedRuntime({
    pin: builtPin(PINNED),
    fetchImpl: siteServing({
      ...Object.fromEntries(PINNED),
      [`${CHUNKS}/main-CCCC3333.mjs`]: "main two",
      [MANIFEST]: "a newer manifest",
    }, calls),
  });
  assert.equal(result.checked, 2);
  assert.ok(!calls.includes(MANIFEST), "the changing manifest address is never read");
});

test("a pinned chunk the live site dropped or changed fails, and every bad name is given", async () => {
  await assert.rejects(checkServedRuntime({
    pin: builtPin(PINNED),
    fetchImpl: siteServing({ [PINNED[1][0]]: "core one" }),
  }), /main-AAAA1111\.mjs.*404/);
  await assert.rejects(checkServedRuntime({
    pin: builtPin(PINNED),
    fetchImpl: siteServing({ [PINNED[1][0]]: "core two" }),
  }), (error) => /main-AAAA1111/.test(error.message) && /chunk-core-BBBB2222.*differs/.test(error.message));
});

test("a chunk held in the offline cache does not hide one the live site dropped", async () => {
  await withTempDir("runtime-served", async (root) => {
    const pin = builtPin(PINNED);
    const pinPath = join(root, "pin.json");
    writeFileSync(pinPath, JSON.stringify(pin));
    const cacheDir = join(root, "cache");
    await hydrateApplicationRuntimeRelease({
      root, pinPath, disposableTree: true, mode: "seed", cacheDir, fetchImpl: siteServing(Object.fromEntries(PINNED)),
    });
    await assert.rejects(checkServedRuntime({ pin, fetchImpl: siteServing({}) }), /404/);
  });
});

test("a failed connection is tried again, and one that keeps failing fails the check", async () => {
  let calls = 0;
  const flaky = async (url) => {
    calls += 1;
    if (calls === 1) throw new Error("reset");
    return siteServing(Object.fromEntries(PINNED))(url);
  };
  assert.equal((await checkServedRuntime({ pin: builtPin(PINNED), fetchImpl: flaky, retryDelayMs: 0 })).checked, 2);
  await assert.rejects(checkServedRuntime({
    pin: builtPin(PINNED), retryDelayMs: 0, fetchImpl: async () => { throw new Error("down"); },
  }), /no answer/);
});

test("the pin holds only content-hashed chunks", async () => {
  const pin = JSON.parse(readFileSync(new URL("../ops/application-runtime-release-pin.json", import.meta.url), "utf8"));
  assert.equal(pin.files.length, 35);
  for (const file of pin.files) {
    assert.match(file.path, /^wincitywork\/assets\/application-runtime\/chunks\/[\w-]+-[A-Z0-9]{8}\.mjs$/);
    assert.equal(file.url, `/${file.path}`);
  }
  await withTempDir("runtime-mutable", async (root) => {
    const pinPath = join(root, "pin.json");
    writeFileSync(pinPath, JSON.stringify(builtPin([[MANIFEST, "manifest"]])));
    await assert.rejects(hydrateApplicationRuntimeRelease({
      root, pinPath, disposableTree: true, mode: "live", fetchImpl: siteServing({ [MANIFEST]: "manifest" }),
    }), /not a content-hashed chunk/);
  });
});

test("CI reads the pinned chunks from the live site whether or not its cache is warm", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = ci.match(/- name: Check the live site still serves every pinned app script\n([\s\S]*?)(?=\n      - )/)?.[1] || "";
  assert.match(step, /hydrate_application_runtime_release\.mjs --check-served/);
  assert.match(step, /pull_request/);
  assert.match(step, /merge_group/);
  assert.doesNotMatch(step, /cache-hit/);
});

test("browser builds and offline CI hydrate the compiled runtime after the pin cache restore", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const build = readFileSync(new URL("../tools/build_cloudflare_pages.mjs", import.meta.url), "utf8");
  const prep = readFileSync(new URL("../tools/prepare_functional_site.sh", import.meta.url), "utf8");
  const seed = readFileSync(new URL("../tools/seed_pins.mjs", import.meta.url), "utf8");
  const capture = readFileSync(new URL("../tools/serve_near_you_capture.mjs", import.meta.url), "utf8");
  assert.match(build, /hydrate_application_runtime_release\.mjs/);
  assert.ok(build.indexOf("hydrate_application_runtime_release.mjs") < build.indexOf("check_client_module_assets.mjs"));
  assert.match(prep, /hydrate_application_runtime_release\.mjs --disposable-tree --overlay-site-dir _site/);
  assert.match(seed, /hydrate_application_runtime_release\.mjs/);
  assert.match(capture, /tools\/hydrate_application_runtime_release\.mjs/);
  assert.match(capture, /--disposable-tree/);
  assert.match(capture, /RUNTIME_PREFIX/);
  assert.match(ci, /ensure-application-runtime-release/);
  const restore = ci.indexOf("actions/cache/restore@v4");
  const overlay = ci.indexOf("ensure-application-runtime-release");
  assert.ok(restore > 0 && overlay > restore);
});
