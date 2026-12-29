import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  countCouplingsInText,
  evaluateBoundary,
  extractPagesWorkerLiteralPaths,
  extractTopLevelSiteEntries,
  extractWranglerZoneRoutes,
} from "../tools/civic_engine_boundary_guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = path.join(ROOT, "architecture/civic-engine-boundary.json");

test("civic_engine_boundary_guard.mjs --check passes on the committed repository", () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, "tools/civic_engine_boundary_guard.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK: civic-engine boundary verified/);
});

test("evaluateBoundary blocks undeclared org/campaign routes across site/, wrangler.toml, _routes.json, and _worker.js", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const errors = evaluateBoundary({
    manifest,
    trackedSiteEntries: [...manifest.civic_engine.site_entries, "site/campaign-landing"],
    wranglerZoneRoutes: [...manifest.civic_engine.worker_zone_routes, "cityscroll.org/campaign-landing"],
    pagesRoutes: [...manifest.civic_engine.pages_routes, "/campaign-landing*"],
    pagesWorkerLiteralPaths: ["/start", "/campaign-landing"],
    observedCouplings: {},
  });

  assert.ok(errors.some((e) => e.includes('Undeclared top-level site surface "site/campaign-landing"')));
  assert.ok(errors.some((e) => e.includes('Undeclared worker/wrangler.toml zone route "cityscroll.org/campaign-landing"')));
  assert.ok(errors.some((e) => e.includes('Undeclared site/_routes.json include "/campaign-landing*"')));
  assert.ok(errors.some((e) => e.includes('Undeclared site/_worker.js literal pathname "/campaign-landing"')));
});

test("evaluateBoundary enforces downward-only coupling ratchet and flags stale excised entries", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.deepEqual(manifest.grandfathered_excision_debt.site_entries, []);
  assert.deepEqual(manifest.grandfathered_excision_debt.couplings, {});
  for (const excised of ["site/about.html", "site/changelog.html", "site/privacy.html", "site/standards.html"]) {
    assert.equal(manifest.civic_engine.site_entries.includes(excised), false);
  }

  const ratchet = {
    ...manifest,
    grandfathered_excision_debt: {
      ...manifest.grandfathered_excision_debt,
      couplings: { "site/legacy-outreach.mjs": { "org-outreach-identity": 2 } },
    },
  };

  const increased = evaluateBoundary({
    manifest: ratchet,
    trackedSiteEntries: manifest.civic_engine.site_entries,
    wranglerZoneRoutes: manifest.civic_engine.worker_zone_routes,
    pagesRoutes: manifest.civic_engine.pages_routes,
    pagesWorkerLiteralPaths: [],
    observedCouplings: {
      "site/new_hub_page.mjs": { "external-product-route": 1 },
      "site/legacy-outreach.mjs": { "org-outreach-identity": 99 },
    },
  });
  assert.ok(increased.some((e) => e.includes('New external product or org-outreach coupling in "site/new_hub_page.mjs"')));
  assert.ok(increased.some((e) => e.includes('Coupling ratchet exceeded in "site/legacy-outreach.mjs"')));

  const trackedFilesSet = new Set(Object.keys(ratchet.grandfathered_excision_debt.couplings));
  const decreased = evaluateBoundary({
    manifest: ratchet,
    trackedSiteEntries: manifest.civic_engine.site_entries,
    wranglerZoneRoutes: manifest.civic_engine.worker_zone_routes,
    pagesRoutes: manifest.civic_engine.pages_routes,
    pagesWorkerLiteralPaths: [],
    observedCouplings: {
      "site/legacy-outreach.mjs": { "org-outreach-identity": 1 },
    },
    trackedFilesSet,
  });
  assert.deepEqual(decreased, []);

  const prunedTracked = new Set(trackedFilesSet);
  prunedTracked.delete("site/legacy-outreach.mjs");
  const stale = evaluateBoundary({
    manifest: ratchet,
    trackedSiteEntries: manifest.civic_engine.site_entries,
    wranglerZoneRoutes: manifest.civic_engine.worker_zone_routes,
    pagesRoutes: manifest.civic_engine.pages_routes,
    pagesWorkerLiteralPaths: [],
    observedCouplings: {},
    trackedFilesSet: prunedTracked,
  });
  assert.ok(stale.some((e) => e.includes('Stale grandfathered coupling entry "site/legacy-outreach.mjs"')));
});

test("extractors and coupling scanner parse representative inputs cleanly", () => {
  assert.deepEqual(
    extractTopLevelSiteEntries([
      "site/index.html",
      "site/app/main.mjs",
      "site/book/index.html",
      "site/brand.css",
    ]),
    ["site/app", "site/book", "site/index.html"],
  );

  assert.deepEqual(
    extractWranglerZoneRoutes(`
      routes = [
        { pattern = "api.cityscroll.org", custom_domain = true },
        { pattern = "cityscroll.org/near-you*", zone_name = "cityscroll.org" },
        { pattern = "cityscroll.org/agencies/buildings/relationships-data.json", zone_name = "cityscroll.org" },
      ]
    `),
    ["cityscroll.org/near-you*"],
  );

  assert.deepEqual(
    extractPagesWorkerLiteralPaths(`
      if (pathname === "/start" || pathname === "/start/") return null;
    `),
    ["/start", "/start/"],
  );

  assert.deepEqual(
    countCouplingsInText("Open /wincitywork/live or write to team@cityscroll.org"),
    { "external-product-route": 1, "org-outreach-identity": 1 },
  );
  assert.deepEqual(
    countCouplingsInText('<script type="module" src="/wincitywork/assets/application-runtime/chunks/main-2FB44EVX.mjs"></script>'),
    {},
  );
  assert.deepEqual(
    countCouplingsInText("See /wincitywork/live and /wcw/start"),
    { "external-product-route": 2 },
  );
});

test("no unbundled browser module is kept under site/app", () => {
  // Public pages load the compiled application runtime. A module placed back
  // under site/app would be a second, unpublished copy of that code.
  const appDir = path.join(ROOT, "site/app");
  const modules = existsSync(appDir)
    ? readdirSync(appDir, { recursive: true }).filter((name) => String(name).endsWith(".mjs"))
    : [];
  assert.deepEqual(modules, []);
  const tracked = spawnSync("git", ["ls-files", "--", "site/app"], { cwd: ROOT, encoding: "utf8" });
  if (tracked.status === 0) {
    assert.deepEqual(tracked.stdout.split("\n").filter((name) => name.endsWith(".mjs")), []);
  }
});
