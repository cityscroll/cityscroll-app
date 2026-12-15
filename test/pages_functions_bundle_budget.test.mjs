import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PAGES_FUNCTION_JSON_HEADROOM_BYTES,
  PAGES_FUNCTION_RAW_LIMIT_BYTES,
  importsOutsidePagesDeployment,
  measurePagesFunctionsBundle,
} from "../tools/measure_pages_functions_bundle.mjs";

const ROOT = new URL("../", import.meta.url).pathname;
const ADMIN_CODE_SOURCE = readFileSync(join(ROOT, "site/admin_code.mjs"), "utf8");

test("the Pages Function does not statically import the Admin Code search index", () => {
  assert.doesNotMatch(
    ADMIN_CODE_SOURCE,
    /import\s+[^;]*legal_code\/search\.json/,
    "search.json belongs on the ASSETS / Worker fetch path; bundling it trips Cloudflare's 25 MiB Function ceiling",
  );
  assert.match(ADMIN_CODE_SOURCE, /ADMIN_CODE_SEARCH_INDEX_PATH\s*=\s*"data\/legal_code\/search\.json"/);
});

test("Pages Functions static JSON stays under the deploy headroom mark", () => {
  const report = measurePagesFunctionsBundle({ root: ROOT, entry: join(ROOT, "site/_worker.js") });
  assert.deepEqual(report.missing, [], `graph paths missing from the checkout: ${report.missing.join(", ")}`);
  assert.equal(
    report.json_imports.some((row) => row.path === "site/data/legal_code/search.json"),
    false,
    "Admin Code search index must stay out of the Functions graph",
  );
  assert.ok(
    report.json_import_bytes <= PAGES_FUNCTION_JSON_HEADROOM_BYTES,
    `static JSON in the Functions graph is ${(report.json_import_bytes / (1024 * 1024)).toFixed(2)} MiB; `
    + `keep it at or below ${(PAGES_FUNCTION_JSON_HEADROOM_BYTES / (1024 * 1024)).toFixed(0)} MiB so bundling cannot cross 25 MiB`,
  );
  assert.ok(
    report.module_bytes <= PAGES_FUNCTION_RAW_LIMIT_BYTES,
    `Functions graph ${(report.module_bytes / (1024 * 1024)).toFixed(2)} MiB exceeds the 25 MiB uncompressed ceiling`,
  );
});

test("measure_pages_functions_bundle CLI exits clean on this checkout", () => {
  const result = spawnSync(
    process.execPath,
    [join(ROOT, "tools/measure_pages_functions_bundle.mjs")],
    { encoding: "utf8", cwd: ROOT },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Pages Functions graph guard passed/);
});

// ---- Deployment membership: the edge must not import what the artifact does not hold ----

const LOOKUP_TAIL_PIN = JSON.parse(
  readFileSync(join(ROOT, "ops/first-class-refresh/lookup-tail-release-pin.json"), "utf8"),
);
const RETIRED_LOOKUP_TAIL_PATHS = LOOKUP_TAIL_PIN.datasets.flatMap((dataset) => dataset.files.map((file) => file.path));

test("no module reachable from the Pages Function imports a path the deployment does not hold", () => {
  const report = measurePagesFunctionsBundle({ root: ROOT, entry: join(ROOT, "site/_worker.js") });
  assert.equal(report.ignore_check, "git", "Git must classify ignored paths for this guard to mean anything");
  // The walk reaches the modules that read retired datasets, so an empty result is not vacuous.
  const reached = new Set(report.modules.map((row) => row.path));
  for (const path of ["site/pages_edge.mjs", "site/meeting_document.mjs", "site/legislative_hearing_consequence.mjs"]) {
    assert.ok(reached.has(path), `${path} should be reachable from site/_worker.js`);
  }
  assert.deepEqual(
    report.imports_outside_deployment,
    [],
    "an edge-reachable module imports a retired or generated path; read it as an asset with the data-plane fallback:\n"
      + report.imports_outside_deployment.map((row) => `  ${row.from} -> ${row.path} (${row.reason})`).join("\n"),
  );
});

test("every lookup-tail path in the release pin is one the guard would refuse", () => {
  assert.ok(RETIRED_LOOKUP_TAIL_PATHS.length >= 40, "the pin should carry the retired cohort");
  const { ignore_check: ignoreCheck, rows } = importsOutsidePagesDeployment(
    RETIRED_LOOKUP_TAIL_PATHS.map((path) => ({ path, from: "site/example.mjs" })),
    { root: ROOT },
  );
  assert.equal(ignoreCheck, "git");
  assert.deepEqual(rows.map((row) => row.path).sort(), [...RETIRED_LOOKUP_TAIL_PATHS].sort());
});

test("the walk sees a dynamic JSON import with an options argument, present in the checkout or not", (t) => {
  const tree = mkdtempSync(join(tmpdir(), "pages-function-graph-"));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  mkdirSync(join(tree, "site/data"), { recursive: true });
  writeFileSync(join(tree, "site/_config.yml"), "include:\n  - _worker.js\n\nexclude:\n  - data/retired_lookup.json\n  - tools\n");
  writeFileSync(join(tree, "site/_worker.js"), 'import "./edge.mjs";\n');
  writeFileSync(
    join(tree, "site/edge.mjs"),
    'export const load = () => import("./data/retired_lookup.json", { with: { type: "json" } });\n'
      + 'export const kept = () => import("./data/kept.json", { with: { type: "json" } });\n',
  );
  writeFileSync(join(tree, "site/data/kept.json"), "{}\n");
  const flagged = (report) => report.imports_outside_deployment.map((row) => `${row.from} -> ${row.path}: ${row.reason}`);
  const expected = ["site/edge.mjs -> site/data/retired_lookup.json: excluded from the Pages artifact"];

  // Absent, as in a plain checkout and in the deployed artifact.
  const absent = measurePagesFunctionsBundle({ root: tree, entry: join(tree, "site/_worker.js") });
  assert.deepEqual(flagged(absent), expected);
  assert.deepEqual(absent.missing, ["site/data/retired_lookup.json"]);

  // Present, as in a checkout that restored the release: still not deployable.
  writeFileSync(join(tree, "site/data/retired_lookup.json"), "{}\n");
  const restored = measurePagesFunctionsBundle({ root: tree, entry: join(tree, "site/_worker.js") });
  assert.deepEqual(flagged(restored), expected);
  assert.deepEqual(restored.missing, []);
});

test("an ignored import is refused wherever it sits, and an unanswerable ignore check is reported", () => {
  const imports = [
    { path: "site/data/retired.json", from: "site/a.mjs" },
    { path: "site/data/tracked.json", from: "site/a.mjs" },
    { path: "site/tools/helper.mjs", from: "site/b.mjs" },
  ];
  const checked = importsOutsidePagesDeployment(imports, {
    excludes: ["tools"],
    ignored: new Set(["site/data/retired.json"]),
  });
  assert.equal(checked.ignore_check, "git");
  assert.deepEqual(checked.rows, [
    { path: "site/data/retired.json", from: "site/a.mjs", reason: "ignored by Git" },
    { path: "site/tools/helper.mjs", from: "site/b.mjs", reason: "excluded from the Pages artifact" },
  ]);
  assert.equal(importsOutsidePagesDeployment(imports, { excludes: [], ignored: null }).ignore_check, "unavailable");
});

test("the Worker bundle restores the lookup-tail pin before bundling the retired datasets it imports", () => {
  // The Worker is bundled at deploy time from a checkout, so it may import a
  // retired dataset only because its deploy restores the pinned release first.
  const graph = measurePagesFunctionsBundle({ root: ROOT, entry: join(ROOT, "worker/src/worker.mjs") });
  const retired = new Set(RETIRED_LOOKUP_TAIL_PATHS);
  const imported = graph.imports_outside_deployment.filter((row) => retired.has(row.path));
  if (!imported.length) return;
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-worker.yml"), "utf8");
  const bundleAt = workflow.search(/wrangler@\S+ deploy --dry-run/);
  assert.ok(bundleAt > -1, "the Worker deploy should bundle with a dry run before deploying");
  const jobStart = workflow.lastIndexOf("\n  deploy:\n", bundleAt);
  assert.ok(jobStart > -1, "the bundle step should sit in the deploy job");
  const restoreAt = workflow.indexOf("./.github/actions/ensure-lookup-tail-release", jobStart);
  assert.ok(
    restoreAt > -1 && restoreAt < bundleAt,
    "the deploy job must restore the lookup-tail pin before bundling: "
      + imported.map((row) => `${row.from} -> ${row.path}`).join(", "),
  );
});
