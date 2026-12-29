#!/usr/bin/env node
/**
 * Measure the browser module graph a route must fetch before the application
 * reports itself ready, and generate the preload manifest the edge-rendered
 * Notice document announces.
 *
 * The cold chain is read out of the pinned compiled application runtime:
 * its recorded boot chains and each chunk's static imports, plus the public
 * modules those chunks still request from this repository.
 *
 *   node tools/notice_cold_path.mjs                 # report every route
 *   node tools/notice_cold_path.mjs --json          # machine-readable report
 *   node tools/notice_cold_path.mjs --write         # refresh the preload manifest
 *   node tools/notice_cold_path.mjs --check         # fail when the manifest or budget drifts
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, posix, resolve } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE_ROOT = join(ROOT, "site");
const PIN_PATH = join(ROOT, "ops/first-class-refresh/application-runtime-release-pin.json");
const PIN = JSON.parse(readFileSync(PIN_PATH, "utf8"));
const PIN_FILES = new Map((PIN.files || []).map((file) => [`/${file.path}`, file]));
export const MAIN_URL_PATH = PIN.entrypoints.main.bundle_url;
const MANIFEST_PATH = join(SITE_ROOT, "notice_module_preload.mjs");
const BUDGET_PATH = join(ROOT, "architecture", "notice-cold-path-budget.json");

const STATIC_IMPORT_RE = /^\s*(?:import|export)\s+(?:(?:[\w$*\s{},]+?)\s+from\s+)?["']([^"']+)["']/gm;

function isExternalSpecifier(specifier) {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(specifier);
}

/** Resolve one import specifier to the URL path the browser would request. */
export function resolveModuleUrl(importerUrlPath, specifier) {
  if (!specifier || isExternalSpecifier(specifier)) return null;
  const path = specifier.split(/[?#]/, 1)[0];
  if (!path) return null;
  const base = path.startsWith("/") ? path : posix.join(posix.dirname(importerUrlPath), path);
  return posix.normalize(base.startsWith("/") ? base : `/${base}`);
}

function hasModule(urlPath) {
  if (PIN_FILES.has(urlPath)) return true;
  return sourcePathFor(urlPath) !== null;
}

function sourcePathFor(urlPath) {
  if (!urlPath.startsWith("/") || urlPath.includes("..")) return null;
  const candidate = resolve(SITE_ROOT, `.${urlPath}`);
  if (candidate !== SITE_ROOT && !candidate.startsWith(`${SITE_ROOT}/`)) return null;
  return existsSync(candidate) && statSync(candidate).isFile() ? candidate : null;
}

/** The modules one module statically imports, as URL paths. */
export function staticImports(urlPath) {
  const pinned = PIN_FILES.get(urlPath);
  const declared = Array.isArray(pinned?.static_imports) ? pinned.static_imports : null;
  if (declared) return declared.filter((item) => hasModule(item));
  const sourcePath = sourcePathFor(urlPath);
  if (!sourcePath) return [];
  const source = readFileSync(sourcePath, "utf8").replace(/import\s*\(/g, "dynamic(");
  const out = [];
  for (const match of source.matchAll(STATIC_IMPORT_RE)) {
    const resolved = resolveModuleUrl(urlPath, match[1]);
    if (resolved && hasModule(resolved)) out.push(resolved);
  }
  return [...new Set(out)];
}

function moduleBytes(urlPath) {
  const pinned = PIN_FILES.get(urlPath);
  if (pinned && Number.isInteger(pinned.bytes)) return pinned.bytes;
  const source = sourcePathFor(urlPath);
  return source ? statSync(source).size : 0;
}

/**
 * The awaited boot sequence recorded from the compiled loader.
 *
 * `route` is "notice", "other", or "home". The notice chain omits the five
 * lens groups; the other chain includes them.
 */
export function bootChain(route) {
  const chain = PIN.boot_chains?.[route];
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new Error(`application runtime pin has no ${route} boot chain`);
  }
  return [...chain];
}

/**
 * Walk one boot chain into the complete module graph the browser fetches, the
 * bytes it transfers, and the depth of the request waterfall.
 *
 * A stage costs one request round trip plus the depth of whatever new modules
 * its own static imports reveal — that nesting is what a preload hint removes.
 */
export function measureChain(chain) {
  const discovered = new Set();
  const ordered = [];
  let serialRequestStages = 0;
  for (const entry of chain) {
    if (!hasModule(entry)) continue;
    let frontier = discovered.has(entry) ? [] : [entry];
    let depth = 0;
    while (frontier.length) {
      depth += 1;
      const next = [];
      for (const urlPath of frontier) {
        if (discovered.has(urlPath)) continue;
        discovered.add(urlPath);
        ordered.push(urlPath);
        for (const dependency of staticImports(urlPath)) {
          if (!discovered.has(dependency)) next.push(dependency);
        }
      }
      frontier = [...new Set(next)];
    }
    serialRequestStages += depth;
  }
  return {
    modules: ordered,
    moduleCount: ordered.length,
    bytes: ordered.reduce((total, urlPath) => total + moduleBytes(urlPath), 0),
    awaitedStages: chain.filter((entry) => hasModule(entry)).length,
    serialRequestStages,
  };
}

/** The Notice route's cold boot: chain, graph, bytes, waterfall depth. */
export function measureNoticeColdPath() {
  return measureChain(bootChain("notice"));
}

/** The same measurement for every other route, where no lens group is gated. */
export function measureLensRouteColdPath() {
  return measureChain(bootChain("other"));
}

/** The Home route paints from its own entry, not the application loader. */
export function measureHomeColdPath() {
  return measureChain(bootChain("home"));
}

const MANIFEST_HEADER = `// Generated by tools/notice_cold_path.mjs — do not edit by hand.
//
// Every module a cold Notice boot fetches before the application reports itself
// ready, apart from the entry module the document already requests. The
// edge-rendered Notice document announces these so the browser can request them
// in parallel instead of discovering them one import at a time.
// Run \`node tools/notice_cold_path.mjs --write\` after changing the loader or any
// module on the chain; \`--check\` fails when this file no longer matches.
`;

export function renderManifest(modules) {
  // The document already requests the entry module through its own script tag.
  const hinted = modules.filter((urlPath) => urlPath !== MAIN_URL_PATH);
  const body = hinted.map((urlPath) => `  ${JSON.stringify(urlPath)},`).join("\n");
  return `${MANIFEST_HEADER}\nexport const NOTICE_MODULE_PRELOADS = Object.freeze([\n${body}\n]);\n`;
}

function readBudget() {
  return JSON.parse(readFileSync(BUDGET_PATH, "utf8"));
}

function formatReport(label, measurement) {
  return `${label}: ${measurement.moduleCount} modules, ${measurement.bytes} bytes, `
    + `${measurement.awaitedStages} awaited stages, ${measurement.serialRequestStages} serial request stages`;
}

export function main(argv = process.argv.slice(2)) {
  const notice = measureNoticeColdPath();
  if (argv.includes("--write")) {
    writeFileSync(MANIFEST_PATH, renderManifest(notice.modules));
    process.stdout.write(`wrote ${notice.modules.length - 1} preload entries to site/notice_module_preload.mjs\n`);
    return 0;
  }
  if (argv.includes("--check")) {
    const failures = [];
    const expected = renderManifest(notice.modules);
    const actual = existsSync(MANIFEST_PATH) ? readFileSync(MANIFEST_PATH, "utf8") : "";
    if (actual !== expected) {
      failures.push("site/notice_module_preload.mjs is stale — run node tools/notice_cold_path.mjs --write");
    }
    const budget = readBudget();
    if (notice.moduleCount > budget.maxModules) {
      failures.push(`Notice cold path loads ${notice.moduleCount} modules, ceiling is ${budget.maxModules}`);
    }
    if (notice.bytes > budget.maxBytes) {
      failures.push(`Notice cold path transfers ${notice.bytes} bytes, ceiling is ${budget.maxBytes}`);
    }
    if (notice.serialRequestStages > budget.maxSerialRequestStages) {
      failures.push(`Notice cold path has ${notice.serialRequestStages} serial request stages, ceiling is ${budget.maxSerialRequestStages}`);
    }
    for (const failure of failures) process.stderr.write(`notice-cold-path: ${failure}\n`);
    if (!failures.length) process.stdout.write(`notice-cold-path: ${formatReport("notice", notice)}\n`);
    return failures.length ? 1 : 0;
  }
  const report = {
    notice,
    lensRoute: measureLensRouteColdPath(),
    home: measureHomeColdPath(),
  };
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${formatReport("notice", report.notice)}\n`);
  process.stdout.write(`${formatReport("lens route (money/land/exams/staffing/meetings ungated)", report.lensRoute)}\n`);
  process.stdout.write(`${formatReport("home", report.home)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
