import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  PIN_SCHEMA,
  assertSafeRuntimePath,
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
      runtimeOverlayPath(site, "wincitywork/assets/application-runtime/manifest.json"),
      join(site, "wincitywork/assets/application-runtime/manifest.json"),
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
