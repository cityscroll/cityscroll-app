#!/usr/bin/env node
/**
 * Civic Engine Boundary Guard (open-core / edge path-based routing ratchet).
 *
 * Enforces that the public open-source civic hub (`cityscroll-app`) does not
 * accumulate new organization-specific pages, campaign/QR redirects, or
 * hardcoded proprietary-product coupling. Existing org/product surfaces are
 * recorded in `architecture/civic-engine-boundary.json` as downward-only
 * grandfathered excision debt so active work is uninterrupted while every new
 * violation fails CI immediately.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_REL = "architecture/civic-engine-boundary.json";
export const SCHEMA = "cityscroll.civic_engine_boundary.v1";

const AGENCY_REL_ROUTE_RE = /^cityscroll\.org\/agencies\/[a-z0-9-]+\/relationships-data\.json$/;

export const COUPLING_RULES = Object.freeze([
  {
    id: "external-product-route",
    description: "Hardcoded route or branding reference to a separately mounted commercial product",
    pattern: /\bwincitywork\b|\/wincitywork\b|\/wcw(?:\/|["'`?#]|$)/gi,
  },
  {
    id: "org-outreach-identity",
    description: "Organization team inbox, beta-recruitment CTA, or start-preview cookie coupling",
    pattern: /team@cityscroll\.org|Join as a beta|cityscroll_start_preview/gi,
  },
]);

const SOURCE_EXT_RE = /\.(?:html|mjs|js|css|json)$/i;
const EXCLUDED_COUPLING_PREFIXES = [
  "site/data/",
  "site/i18n/",
  "site/guide/",
  "site/agencies/",
  "site/parcels/",
  "site/browse/",
];
const EXCLUDED_COUPLING_FILES = new Set(["site/i18n.js"]);

function gitLsFiles(root) {
  const result = spawnSync("git", ["-C", root, "ls-files"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || "git ls-files failed");
  }
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

export function extractTopLevelSiteEntries(trackedFiles) {
  const entries = new Set();
  for (const file of trackedFiles) {
    if (!file.startsWith("site/")) continue;
    const parts = file.split("/");
    if (parts.length === 2) {
      if (parts[1].endsWith(".html")) entries.add(`site/${parts[1]}`);
    } else if (parts.length >= 3) {
      entries.add(`site/${parts[1]}`);
    }
  }
  return [...entries].sort();
}

export function extractWranglerZoneRoutes(wranglerTomlText) {
  const routes = [];
  const lineRe = /\{\s*pattern\s*=\s*"([^"]+)"([^}]*)\}/g;
  for (const match of wranglerTomlText.matchAll(lineRe)) {
    const pattern = match[1];
    const attrs = match[2] || "";
    if (/custom_domain\s*=\s*true/.test(attrs)) continue;
    if (AGENCY_REL_ROUTE_RE.test(pattern)) continue;
    routes.push(pattern);
  }
  return [...new Set(routes)].sort();
}

export function extractPagesRoutes(routesJsonText) {
  const parsed = JSON.parse(routesJsonText);
  return [...new Set(parsed.include ?? [])].sort();
}

export function extractPagesWorkerLiteralPaths(workerJsText) {
  const paths = new Set();
  const re = /pathname\s*===\s*"(\/[^"]*)"/g;
  for (const match of workerJsText.matchAll(re)) {
    paths.add(match[1]);
  }
  return [...paths].sort();
}

export function isCouplingScanTarget(relPath) {
  if (!relPath.startsWith("site/") && !relPath.startsWith("worker/src/")) return false;
  if (!SOURCE_EXT_RE.test(relPath)) return false;
  if (EXCLUDED_COUPLING_FILES.has(relPath)) return false;
  for (const prefix of EXCLUDED_COUPLING_PREFIXES) {
    if (relPath.startsWith(prefix)) return false;
  }
  return true;
}

// Compiled application assets are public static files. They are not a second
// product route. Every other /wincitywork or /wcw reference stays blocked.
export const COMPILED_RUNTIME_ASSET_PREFIX = "/wincitywork/assets/application-runtime/";

export function textForCouplingScan(text) {
  return String(text).split(COMPILED_RUNTIME_ASSET_PREFIX).join("/");
}

export function countCouplingsInText(text) {
  const scanned = textForCouplingScan(text);
  const counts = {};
  for (const rule of COUPLING_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let count = 0;
    for (const _ of scanned.matchAll(re)) count += 1;
    if (count > 0) counts[rule.id] = count;
  }
  return counts;
}

export function scanTreeCouplings(root, trackedFiles) {
  const findings = {};
  for (const relPath of trackedFiles) {
    if (!isCouplingScanTarget(relPath)) continue;
    const text = readFileSync(path.join(root, relPath), "utf8");
    const counts = countCouplingsInText(text);
    if (Object.keys(counts).length > 0) {
      findings[relPath] = counts;
    }
  }
  return Object.fromEntries(Object.entries(findings).sort(([a], [b]) => a.localeCompare(b)));
}

export function evaluateBoundary({
  manifest,
  trackedSiteEntries,
  wranglerZoneRoutes,
  pagesRoutes,
  pagesWorkerLiteralPaths,
  observedCouplings,
  trackedFilesSet = null,
}) {
  const errors = [];

  if (manifest?.schema !== SCHEMA) {
    errors.push(`${MANIFEST_REL}: expected schema "${SCHEMA}", got "${manifest?.schema}"`);
  }

  const allowedSiteEntries = new Set([
    ...(manifest?.civic_engine?.site_entries ?? []),
    ...(manifest?.grandfathered_excision_debt?.site_entries ?? []),
  ]);
  for (const entry of trackedSiteEntries) {
    if (!allowedSiteEntries.has(entry)) {
      errors.push(
        `Undeclared top-level site surface "${entry}": organization pages and campaign routes belong in an edge-mounted external surface, not in the public civic engine.`,
      );
    }
  }

  const allowedZoneRoutes = new Set([
    ...(manifest?.civic_engine?.worker_zone_routes ?? []),
    ...(manifest?.grandfathered_excision_debt?.worker_zone_routes ?? []),
  ]);
  for (const route of wranglerZoneRoutes) {
    if (!allowedZoneRoutes.has(route)) {
      errors.push(
        `Undeclared worker/wrangler.toml zone route "${route}": mount organization or product routes via separate Cloudflare Worker zone routes outside this repository.`,
      );
    }
  }

  const allowedPagesRoutes = new Set([
    ...(manifest?.civic_engine?.pages_routes ?? []),
    ...(manifest?.grandfathered_excision_debt?.pages_routes ?? []),
  ]);
  for (const route of pagesRoutes) {
    if (!allowedPagesRoutes.has(route)) {
      errors.push(
        `Undeclared site/_routes.json include "${route}": register civic-engine routes explicitly or mount org/campaign routes externally at the edge.`,
      );
    }
  }

  const allowedPagesWorkerPaths = new Set([
    ...(manifest?.civic_engine?.pages_worker_literal_paths ?? []),
    ...(manifest?.grandfathered_excision_debt?.pages_worker_literal_paths ?? []),
  ]);
  for (const literalPath of pagesWorkerLiteralPaths) {
    if (!allowedPagesWorkerPaths.has(literalPath)) {
      errors.push(
        `Undeclared site/_worker.js literal pathname "${literalPath}": do not add org/campaign edge redirects or pages inside site/_worker.js.`,
      );
    }
  }

  const grandfatheredCouplings = manifest?.grandfathered_excision_debt?.couplings ?? {};
  for (const [file, counts] of Object.entries(observedCouplings)) {
    const allowed = grandfatheredCouplings[file];
    if (!allowed) {
      errors.push(
        `New external product or org-outreach coupling in "${file}" (${JSON.stringify(counts)}): keep the public civic engine free of new org/product coupling.`,
      );
      continue;
    }
    for (const [ruleId, observedCount] of Object.entries(counts)) {
      const ceiling = allowed[ruleId] ?? 0;
      if (observedCount > ceiling) {
        errors.push(
          `Coupling ratchet exceeded in "${file}" for "${ruleId}": observed ${observedCount} > ceiling ${ceiling}.`,
        );
      }
    }
  }

  if (trackedFilesSet) {
    for (const file of Object.keys(grandfatheredCouplings)) {
      if (!trackedFilesSet.has(file)) {
        errors.push(
          `Stale grandfathered coupling entry "${file}" in ${MANIFEST_REL}: remove excised files from the debt manifest to tighten the ratchet.`,
        );
      }
    }
  }

  return errors;
}

function inspectRepo(root = ROOT) {
  const trackedFiles = gitLsFiles(root);
  const trackedFilesSet = new Set(trackedFiles);
  const trackedSiteEntries = extractTopLevelSiteEntries(trackedFiles);
  const wranglerZoneRoutes = extractWranglerZoneRoutes(
    readFileSync(path.join(root, "worker/wrangler.toml"), "utf8"),
  );
  const pagesRoutes = extractPagesRoutes(
    readFileSync(path.join(root, "site/_routes.json"), "utf8"),
  );
  const pagesWorkerLiteralPaths = extractPagesWorkerLiteralPaths(
    readFileSync(path.join(root, "site/_worker.js"), "utf8"),
  );
  const observedCouplings = scanTreeCouplings(root, trackedFiles);
  return {
    trackedFilesSet,
    trackedSiteEntries,
    wranglerZoneRoutes,
    pagesRoutes,
    pagesWorkerLiteralPaths,
    observedCouplings,
  };
}

function buildBaselineManifest(observed) {
  // These documents are served outside this repository. A copy here is undeclared
  // and fails the boundary check; the ceiling cannot be raised by inventory rebuild.
  const EXCISED_SITE = new Set([
    "site/about.html",
    "site/changelog.html",
    "site/privacy.html",
    "site/standards.html",
  ]);
  const GRANDFATHERED_SITE = new Set([
    "site/start",
  ]);
  const GRANDFATHERED_ZONE = new Set([
    "cityscroll.org",
    "cityscroll.org/start",
    "cityscroll.org/start/",
  ]);
  const GRANDFATHERED_PAGES_WORKER = new Set(["/start", "/start/"]);

  return {
    schema: SCHEMA,
    invariant:
      "The public civic engine repository serves open civic records, lenses, canonical entity permalinks, and public data APIs. Organization-specific pages, outreach forms, campaign/QR redirects, and commercial products are mounted separately via edge path-based routing.",
    civic_engine: {
      site_entries: observed.trackedSiteEntries.filter(
        (e) => !GRANDFATHERED_SITE.has(e) && !EXCISED_SITE.has(e),
      ),
      worker_zone_routes: observed.wranglerZoneRoutes.filter((r) => !GRANDFATHERED_ZONE.has(r)),
      pages_routes: observed.pagesRoutes,
      pages_worker_literal_paths: observed.pagesWorkerLiteralPaths.filter(
        (p) => !GRANDFATHERED_PAGES_WORKER.has(p),
      ),
    },
    grandfathered_excision_debt: {
      policy:
        "Downward-only ratchet. Existing organization and external-product surfaces remain grandfathered until excised to edge-mounted services; new routes or higher coupling counts fail CI.",
      site_entries: observed.trackedSiteEntries.filter((e) => GRANDFATHERED_SITE.has(e)),
      worker_zone_routes: observed.wranglerZoneRoutes.filter((r) => GRANDFATHERED_ZONE.has(r)),
      pages_routes: [],
      pages_worker_literal_paths: observed.pagesWorkerLiteralPaths.filter((p) =>
        GRANDFATHERED_PAGES_WORKER.has(p),
      ),
      couplings: observed.observedCouplings,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const observed = inspectRepo(ROOT);

  if (args.has("--inventory")) {
    const manifest = buildBaselineManifest(observed);
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    process.exit(0);
  }

  const manifest = JSON.parse(readFileSync(path.join(ROOT, MANIFEST_REL), "utf8"));
  const errors = evaluateBoundary({ manifest, ...observed });
  if (errors.length > 0) {
    for (const err of errors) console.error(`ERROR: ${err}`);
    process.exit(1);
  }
  console.log(
    `OK: civic-engine boundary verified (${observed.trackedSiteEntries.length} site entries, `
      + `${observed.wranglerZoneRoutes.length} worker zone routes, `
      + `${Object.keys(observed.observedCouplings).length} grandfathered coupling files within ratchet).`,
  );
}
