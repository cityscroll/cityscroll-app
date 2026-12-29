import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { MAPLIBRE_PIN } from "../site/geography_navigation_map.mjs";
import pages, { renderNoticeDocument, stampDocument } from "../site/pages_edge.mjs";
import {
  MAX_RETAINED_CODE_GENERATIONS,
  stampStaticAssets,
  previousCode,
} from "../tools/stamp_static_assets.mjs";

function build(t, leaf, previous, now = 0, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "code-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  copyFileSync("site/pages_edge.mjs", join(root, "pages_edge.mjs"));
  put("now/index.html", '<base href="/"><script src="analytics.js?v=1.4.0"></script><link rel="stylesheet" href="/brand.css"><script src="app/main.mjs"></script>');
  put("analytics.js", 'import "./app/main.mjs"; import("/rum.mjs");');
  put("rum.mjs", 'import "./app/leaf.mjs";');
  put("app/main.mjs", 'import("./leaf.mjs"); new URL("../data/file.json", import.meta.url);');
  put("app/leaf.mjs", leaf);
  put("app/model.mjs", [
    'import data from "../data/file.json" with { type: "json" };',
    'import("../data/file.json", { with: { type: "json" } });',
    'new URL(\n  "../data/file.json",\n  import.meta.url,\n);',
    'fetch("./data/file.json");',
    'new URL("../data/glyphs", import.meta.url).href + "/{range}.pbf";',
  ].join("\n"));
  put("beta_flags.js", "");
  put("brand.css", "body {}");
  put("data/file.json", "{}");
  put("wincitywork/app.js", "");
  const { files = {}, ...options } = extra;
  for (const [path, body] of Object.entries(files)) put(path, body);
  const prefix = stampStaticAssets(root, { previous, now, ...options });
  const read = path => readFileSync(join(root, path), "utf8");
  const ASSETS = {
    async fetch(req) {
      const path = new URL(req.url).pathname;
      try {
        return new Response(read(path), { headers: { "Cache-Control": "public, max-age=0, must-revalidate", "Content-Type": path.endsWith(".css") ? "text/css" : "application/javascript" } });
      } catch {
        return new Response("<html>", { headers: { "Content-Type": "text/html" } });
      }
    },
  };
  const request = path => pages.fetch(new Request("https://example.org" + path), { ASSETS });
  return { root, prefix, read, request, previous: readFileSync(join(root, "static-code-history.bin")) };
}

test("nested edits invalidate the complete graph and retain exact code through rapid deployments", async t => {
  const first = build(t, "export default 1");
  const second = build(t, "export default 2", first.previous, 100 * 3600000);
  const third = build(t, "export default 3", second.previous, 101 * 3600000);
  assert.notEqual(first.prefix, second.prefix);
  for (const { prefix, read } of [first, second]) {
    const page = read("now/index.html");
    for (const file of ["analytics.js", "brand.css", "app/main.mjs"]) {
      assert.ok(page.includes('"' + prefix + "/" + file + '"'));
    }
    assert.ok(read(prefix + "/analytics.js").includes(prefix + "/rum.mjs"));
    assert.ok(read(prefix + "/app/main.mjs").includes('"/data/file.json"'));
    for (const file of ["analytics.js", "rum.mjs", "brand.css", "app/main.mjs", "app/leaf.mjs"]) {
      const response = await third.request(prefix + "/" + file);
      assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal(await response.text(), read(prefix + "/" + file));
    }
  }
  assert.equal(second.read("app/leaf.mjs"), "export default 2");
  assert.equal(second.read(first.prefix + "/app/leaf.mjs"), "export default 1");
});

test("versioned modules resolve JSON imports and module-relative data outside the code tree", t => {
  const { prefix, read } = build(t, "export default 1");
  const model = read(prefix + "/app/model.mjs");
  assert.ok(model.includes('from "/data/file.json" with { type: "json" }'));
  assert.ok(model.includes('import("/data/file.json", { with: { type: "json" } })'));
  assert.match(model, /new URL\(\s*"\/data\/file.json",\s*import\.meta\.url/);
  assert.ok(model.includes('fetch("./data/file.json")'));
  // A directory is named without a trailing slash; the separator travels with the appended name.
  assert.ok(model.includes('new URL("/data/glyphs", import.meta.url).href + "/{range}.pbf"'));
});

test("an embedded JSON module is written into the code that imports it", t => {
  const registry = { schema: "fixture.registry.v1", rows: [{ id: "a", label: "Line \u2028 separator" }] };
  const { root, prefix, read } = build(t, "export default 1", undefined, 0, {
    embeddedJson: ["data/registry.json"],
    files: {
      "data/registry.json": JSON.stringify(registry, null, 2),
      "app/registry_user.mjs": 'import registry from "../data/registry.json" with { type: "json" };\nexport default registry;\n',
    },
  });
  const served = read(prefix + "/app/registry_user.mjs");
  assert.ok(!served.includes("/data/registry.json"), served);
  assert.ok(!/\bimport\s+registry\b/.test(served));
  // Other JSON modules still resolve to the published data tree.
  assert.ok(read(prefix + "/app/model.mjs").includes('from "/data/file.json" with { type: "json" }'));
  return import(pathToFileURL(join(root, prefix, "app/registry_user.mjs")).href)
    .then(module => assert.deepEqual(module.default, registry));
});

test("an embedded JSON module that is missing or not JSON stops the build", t => {
  for (const body of [null, "{not json"]) {
    const files = { "app/registry_user.mjs": 'import registry from "../data/registry.json" with { type: "json" };\n' };
    if (body !== null) files["data/registry.json"] = body;
    assert.throws(() => build(t, "export default 1", undefined, 0, { embeddedJson: ["data/registry.json"], files }));
  }
});

test("legacy queries bypass immutable caching and the app shell cannot masquerade as code", async t => {
  const { prefix, request, read } = build(t, "export default 1");
  for (const path of ["/analytics.js", "/analytics.js?v=1.4.0", "/beta_flags.js?v=1.0.0", "/brand.css", prefix + "/analytics.js?v=1.4.0"]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  }
  for (const path of [prefix + "/absent.js", prefix + "/wincitywork/app.js", prefix + "/data/file.json", prefix.replace(/[a-f0-9]{64}/, "0".repeat(64)) + "/analytics.js"]) {
    const response = await request(path);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.ok(read("pages_edge.mjs").includes(prefix));
  const notice = renderNoticeDocument({ title: "Notice", canonical: "/notices/1/", id: "1", bodyHtml: "" });
  const names = ["analytics.js", "brand.css", "civic-documents.css", "report_issue.mjs"];
  const stamped = stampDocument(notice, prefix, new Set(names), "/notices/1/");
  for (const name of names) assert.ok(stamped.includes('"' + prefix + "/" + name + '"'));
  const html = '<link rel="modulepreload" href="/rum.mjs"><script src="//example.org/rum.mjs"></script>';
  assert.equal(stampDocument(html, prefix, new Set(["rum.mjs"]), "/meetings/"),
    html.replace('href="/rum', 'href="' + prefix + '/rum'));
});

test("only deployment loads published code and a failed handoff stops the build", async () => {
  const env = { GITHUB_WORKFLOW: "Deploy Cloudflare Pages", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "cityscroll/cityscroll-app" };
  assert.equal(await previousCode({}, assert.fail), null);
  await assert.rejects(previousCode(env, async () => new Response(null, { status: 503 })), /503/);
});

test("the public shell, runtime styles and deferred English dictionary share the code version", t => {
  const root = mkdtempSync(join(tmpdir(), "shell-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [
    "index.html", "data.html", "stats.html", "api.html",
    "i18n", "i18n.js", "app", "analytics.js", "rum_bootstrap.mjs", "beta_flags.js", "traversal.css", "pages_edge.mjs",
  ]) cpSync(join("site", path), join(root, path), { recursive: true });
  const check = mode => execFileSync("python3", ["tools/stamp_i18n_assets.py", "--site-root", root, mode], { stdio: "pipe" });
  check("--stamp");
  check("--verify-built");
  const prefix = stampStaticAssets(root);
  const read = path => readFileSync(join(root, path), "utf8");
  for (const name of ["i18n.js", "analytics.js", "beta_flags.js"]) {
    assert.ok(read("index.html").includes('"' + prefix + "/" + name + '"'));
  }
  assert.match(read("index.html"), /\/wincitywork\/assets\/application-runtime\/chunks\/main-/);
  assert.ok(read(prefix + "/analytics.js").includes(prefix + "/rum_bootstrap.mjs"));
  assert.ok(read(prefix + "/app/traversal.mjs").includes(prefix + "/traversal.css"));
  assert.ok(read(prefix + "/i18n.js").includes('const assetPath = "' + prefix + '/"'));
  assert.equal(read(prefix + "/i18n/en/deferred.js"), read("i18n/en/deferred.js"));
  assert.equal(read(prefix + "/i18n/lang/es.js"), read("i18n/lang/es.js"));
});

test("the versioned map module loads its pinned library, styles and worker from its own code version", async t => {
  const root = mkdtempSync(join(tmpdir(), "map-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pending = ["geography_navigation_map.mjs", "pages_edge.mjs"];
  const copied = new Set();
  while (pending.length) {
    const path = pending.pop();
    if (copied.has(path)) continue;
    copied.add(path);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join("site", path), join(root, path));
    // The edge module only supplies the marker the build step fills in.
    if (path === "pages_edge.mjs") continue;
    for (const [, target] of readFileSync(join("site", path), "utf8").matchAll(/\bfrom\s+["'](\.{1,2}\/[\w./-]+\.mjs)["']/g)) {
      pending.push(join(dirname(path), target));
    }
  }
  const pinned = [MAPLIBRE_PIN.js, MAPLIBRE_PIN.css, MAPLIBRE_PIN.worker];
  for (const path of pinned) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "");
  }
  const prefix = stampStaticAssets(root);
  const module = await import(pathToFileURL(join(root, prefix, "geography_navigation_map.mjs")).href);
  const added = [];
  t.after(() => { delete globalThis.maplibregl; });
  const documentRef = {
    querySelector: () => null,
    createElement: () => ({ dataset: {} }),
    head: {
      querySelector: () => null,
      appendChild(node) {
        added.push(node.src || node.href);
        if (node.src) {
          globalThis.maplibregl = {};
          node.onload();
        }
      },
    },
  };
  // Map fonts stay in their published directory; each font name is appended beneath it.
  assert.ok(readFileSync(join(root, prefix, "geography_navigation_map.mjs"), "utf8")
    .includes('new URL("/vendor/map-fonts", import.meta.url).href + "/{fontstack}/{range}.pbf"'));
  const library = await module.importPinnedMapLibre({ documentRef });
  assert.deepEqual([...added, library.workerUrl].map(url => new URL(url).pathname).sort(),
    pinned.map(path => prefix + "/" + path).sort());
});

test("rapid deployments cap retained code generations and stay within the Pages file budget", async t => {
  let prev = null;
  const deploys = [];
  for (let i = 1; i <= MAX_RETAINED_CODE_GENERATIONS + 4; i += 1) {
    const built = build(t, `export default ${i}`, prev, i * 600_000);
    deploys.push(built);
    prev = built.previous;
  }
  const latest = deploys.at(-1);
  const [generations, bodies] = JSON.parse(gunzipSync(latest.previous));
  assert.equal(generations.length, MAX_RETAINED_CODE_GENERATIONS);
  // Newest retained prior generation is still served immutably; evicted oldest generation returns 404.
  const keptPrev = deploys.at(-2);
  const evictedOldest = deploys[0];
  assert.equal((await latest.request(`${keptPrev.prefix}/app/leaf.mjs`)).status, 200);
  assert.equal((await latest.request(`${evictedOldest.prefix}/app/leaf.mjs`)).status, 404);
  // Evicted blobs are not kept in static-code-history.bin.
  const referenced = new Set(generations.flatMap(g => Object.values(g.manifest)));
  assert.deepEqual(Object.keys(bodies).sort(), [...referenced].sort());

  // Dynamic file-count budget trims older generations before total files exceed maxFiles:
  // fixture has 11 base files + 1 archive + 7 files per generation -> 19 for 1 gen, 26 for 2 gens.
  const tightTwo = build(t, "export default 99", latest.previous, (deploys.length + 1) * 600_000, { maxFiles: 26 });
  const [tightTwoGens] = JSON.parse(gunzipSync(tightTwo.previous));
  assert.equal(tightTwoGens.length, 2, "budget of 26 files fits 11 base + archive + 2 generations");
  assert.equal((await tightTwo.request(`${tightTwo.prefix}/app/leaf.mjs`)).status, 200);
  assert.equal((await tightTwo.request(`${latest.prefix}/app/leaf.mjs`)).status, 200);
  assert.equal((await tightTwo.request(`${keptPrev.prefix}/app/leaf.mjs`)).status, 404);

  const tightOne = build(t, "export default 100", latest.previous, (deploys.length + 2) * 600_000, { maxFiles: 25 });
  const [tightOneGens] = JSON.parse(gunzipSync(tightOne.previous));
  assert.equal(tightOneGens.length, 1, "budget of 25 files keeps only the current generation");
  assert.equal((await tightOne.request(`${tightOne.prefix}/app/leaf.mjs`)).status, 200);
  assert.equal((await tightOne.request(`${latest.prefix}/app/leaf.mjs`)).status, 404);
});
