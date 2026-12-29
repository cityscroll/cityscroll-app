import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { discoverClientModuleGraph } from "../tools/client_module_graph.mjs";
import { checkClientModuleAssets } from "../tools/check_client_module_assets.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const REPOSITORY_ROOT = fileURLToPath(new URL("../", import.meta.url));

function writePublicDocument(root, route, marker) {
  const directory = join(root, route);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "index.html"), `<!doctype html><html><head><title>${marker}</title></head><body><main>${marker}</main></body></html>`);
}

function buildPublicFixture(source, destination, ...flags) {
  return spawnSync(process.execPath, [
    "tools/build_public_site.mjs",
    "--source-dir", source,
    "--site-dir", destination, ...flags,
  ], {
    cwd: REPOSITORY_ROOT,
    encoding: "utf8",
    env: { ...process.env, GENERATION_OUTPUT_RECEIPT: join(destination, "generation-output-receipt.json") },
  });
}

test("public site build publishes capability modules reached by client code", async () => {
  await withTempDir("client-assets", async (temporary) => {
    const siteDir = join(temporary, "_site");
    const result = spawnSync(process.execPath, [
      "tools/build_public_site.mjs",
      "--site-dir",
      siteDir,
    ], { cwd: REPOSITORY_ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(join(siteDir, "capabilities/federated_search.mjs")));
    assert.ok(existsSync(join(siteDir, "capabilities/contracts_analysis.mjs")));
    assert.ok(existsSync(join(siteDir, "capabilities/research_response_limits.mjs")));
    assert.equal(
      existsSync(join(siteDir, "site/official_influence.mjs")),
      false,
      "top-level site/*.mjs modules already served at /<file> must not be duplicated under _site/site/",
    );
    const graph = discoverClientModuleGraph({ rootDir: siteDir });
    assert.ok(graph.modules.has("/capabilities/federated_search.mjs"));
    assert.deepEqual(graph.missing, []);
    const receipt = await checkClientModuleAssets({ siteDir });
    assert.equal(receipt.moduleCount, graph.modules.size);
  });
});

test("minimal site fixtures build without injecting external navigation scripts", async () => {
  await withTempDir("public-site-minimal", async (temporary) => {
    const source = join(temporary, "source");
    const destination = join(temporary, "public");
    writePublicDocument(source, "", "home");
    writePublicDocument(source, "browse", "browse-without-preview");
    const before = readFileSync(join(source, "browse", "index.html"), "utf8");

    const result = buildPublicFixture(source, destination);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(destination, "browse", "index.html"), "utf8"), before);
  });
});

test("client asset guard checks the built artifact over HTTP", async () => {
  await withTempDir("client-assets", async (temporary) => {
    writeFileSync(join(temporary, "index.html"), '<base href="/"><script type="module" src="/main.mjs"></script>');
    writeFileSync(join(temporary, "main.mjs"), 'import "./capabilities/child.mjs";');
    mkdirSync(join(temporary, "capabilities"));
    writeFileSync(join(temporary, "capabilities/child.mjs"), "export const child = true;");
    const receipt = await checkClientModuleAssets({ siteDir: temporary });
    assert.equal(receipt.moduleCount, 2);
  });
});

test("client asset guard accepts JSON modules with their JSON media type", async () => {
  await withTempDir("client-assets", async (temporary) => {
    writeFileSync(join(temporary, "index.html"), '<base href="/"><script type="module" src="/main.mjs"></script>');
    writeFileSync(join(temporary, "main.mjs"), 'import data from "./data.json" with { type: "json" }; export { data };');
    writeFileSync(join(temporary, "data.json"), '{"ok":true}');
    const graph = discoverClientModuleGraph({ rootDir: temporary });
    assert.equal(graph.missing.length, 0);
    assert.equal(graph.modules.size, 2);
    const receipt = await checkClientModuleAssets({ siteDir: temporary });
    assert.equal(receipt.moduleCount, 2);
  });
});

test("client asset guard rejects an unpublished local import", async () => {
  await withTempDir("client-assets", async (temporary) => {
    writeFileSync(join(temporary, "index.html"), '<base href="/"><script type="module" src="/main.mjs"></script>');
    writeFileSync(join(temporary, "main.mjs"), 'import "./capabilities/missing.mjs";');
    await assert.rejects(
      checkClientModuleAssets({ siteDir: temporary }),
      /Client module graph has missing assets: \/capabilities\/missing\.mjs/,
    );
  });
});

test("the refresh capture site supplies the two Worker lookups without adding them to Pages", async () => {
  await withTempDir("capture-data", async temporary => {
    const source = join(temporary, "source");
    const destination = join(temporary, "public");
    writePublicDocument(source, "", "home");
    const lookups = ["committee_graph_lookup.json", "person_hub_lookup.json"];
    mkdirSync(join(source, "data"));
    writeFileSync(join(source, "_config.yml"), "exclude:\n  - data/committee_graph_lookup.json\n  - data/person_hub_lookup.json\n");
    for (const file of lookups) writeFileSync(join(source, "data", file), JSON.stringify({ file }));
    const step = JSON.parse(readFileSync(join(REPOSITORY_ROOT, "ops/first-class-refresh/committed-read-models.json")))
      .rebuild_sequence.find(row => row.id === "capture-site");
    const capture = buildPublicFixture(source, destination, ...step.command.slice(1));
    assert.equal(capture.status, 0, capture.stderr);
    for (const file of lookups) assert.deepEqual(JSON.parse(readFileSync(join(destination, "data", file))), { file });
    const production = buildPublicFixture(source, destination);
    assert.equal(production.status, 0, production.stderr);
    for (const file of lookups) assert.equal(existsSync(join(destination, "data", file)), false);
  });
});
