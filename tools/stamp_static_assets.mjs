import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { hasConfiguredCartoBasemapKey } from "../site/carto_basemap.mjs";
import { codePrefix, stampDocument } from "../site/pages_edge.mjs";
import { PAGES_FILE_COUNT_HEADROOM } from "./check_pages_bundle_sizes.mjs";
import { minifyCss } from "./lib/minify_css.mjs";

const marker = "__STATIC_CODE_ROOT__";
const archive = "static-code-history.bin";
// Bound retained immutable code generations so rapid merges cannot accumulate
// enough versioned copies to cross Cloudflare Pages' 20,000-file plan limit.
export const MAX_RETAINED_CODE_GENERATIONS = 8;
export const DEFAULT_MAX_PAGES_FILES = PAGES_FILE_COUNT_HEADROOM;
const digest = value => createHash("sha256").update(value).digest("hex");
// JSON modules the application boots with that are written into the code
// importing them. Any other JSON module resolves to the published data tree,
// where a release-group head may answer it; a stalled read there would hold
// every route of the application. Each entry is a registry that changes with
// the code, so the deploy's copy is the one to serve. See
// test/app_boot_data_plane.test.mjs.
export const EMBEDDED_JSON_MODULES = Object.freeze(["data/land_procedure_profiles.json"]);
const jsonModuleImport = new RegExp(
  String.raw`\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+(["'])(\.{1,2}\/[\w./-]+\.json)\2` +
    String.raw`\s+with\s*\x7b\s*type\s*:\s*(["'])json\4\s*\x7d\s*;?`,
  "g",
);
const codePath = /^(?!data\/|wincitywork\/|_worker\.js$|pages_edge\.mjs$)(?:[\w.-]+\/)*[\w.-]+\.(?:m?js|css)$/i;

// Relative imports inherit the version directory. Resolve root imports and
// imports that climb above the original root against the unprefixed layout.
function template(path, source, paths, cartoKey, embedJson = () => null) {
  if (cartoKey && /(^|\/)carto_basemap\.mjs$/.test(path)) {
    if (!hasConfiguredCartoBasemapKey(cartoKey)) throw new Error("Invalid public basemap key");
    const declaration = 'export const CARTO_BASEMAP_API_KEY = "";';
    if (!source.includes(declaration)) throw new Error("Missing basemap declaration");
    source = source.replace(declaration, `export const CARTO_BASEMAP_API_KEY = ${JSON.stringify(cartoKey)};`);
  }
  if (path === "i18n.js") {
    if (!source.includes('const assetPath = "/" + path.replace')) throw new Error("Missing dictionary loader");
    return source.replace('const assetPath = "/" + path.replace', `const assetPath = "${marker}/" + path.replace`);
  }
  if (path.startsWith("i18n/")) return source;
  source = source.replace(jsonModuleImport, (whole, name, _quote, url) => {
    const value = embedJson(posix.resolve("/", dirname(path), url).slice(1));
    return value === null ? whole : `const ${name} = ${value};`;
  });
  // JSON module specifiers resolve against the importing script, unlike
  // document-relative fetch calls. Keep the original published data paths.
  source = source.replace(/(\b(?:from\s+|import\s*(?:\(\s*)?))(["'])(\.{1,2}\/[\w./-]+\.json)\2/g,
    (_, start, quote, url) => start + quote + posix.resolve("/", dirname(path), url) + quote);
  // Non-code resources resolved relative to import.meta.url stay at their
  // original locations (including map glyphs and the data tree).
  source = source.replace(/new URL\(\s*(["'])([./][\w./-]+)\1,\s*import\.meta\.url/g,
    (whole, quote, url) => paths.has(posix.resolve("/", dirname(path), url).slice(1))
      ? whole : `new URL(${quote}${posix.resolve("/", dirname(path), url)}${quote}, import.meta.url`);
  return source.replace(/(["'`])((?!\/\/)[\w./-]+\.(?:m?js|css))\1/g, (whole, quote, url) => {
    const target = posix.resolve("/", url.startsWith(".") ? dirname(path) : "", url);
    if (!paths.has(target.slice(1))) return whole;
    if (url.startsWith(".") && !posix.join(dirname(path), url).startsWith("../")) return whole;
    return quote + marker + target + quote;
  });
}

// Only the production deploy imports its predecessor. No publisher reads,
// credentials or network dependency for local, preview or required CI builds.
export async function previousCode(env = process.env, get = fetch) {
  if (env.GITHUB_WORKFLOW !== "Deploy Cloudflare Pages" || env.GITHUB_REF !== "refs/heads/main"
      || env.GITHUB_REPOSITORY !== "cityscroll/cityscroll-app") return null;
  const response = await get(`https://cityscroll.pages.dev/${archive}`, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60000),
  });
  if (response.status !== 200) throw new Error(`Cannot retain previous code: HTTP ${response.status}`);
  // Pre-versioning Pages serves the HTML shell for unknown paths.
  if (response.headers.get("content-type")?.startsWith("text/html")) {
    const shell = await response.text();
    if (!shell.includes("/wincitywork/assets/application-runtime/chunks/main-") || shell.includes(codePrefix)) throw new Error("Missing published code archive");
    return null;
  }
  return Buffer.from(await response.arrayBuffer());
}

export function stampStaticAssets(
  root,
  {
    previous,
    now = 0,
    cartoKey,
    embeddedJson = EMBEDDED_JSON_MODULES,
    maxGenerations = MAX_RETAINED_CODE_GENERATIONS,
    maxFiles = DEFAULT_MAX_PAGES_FILES,
  } = {},
) {
  if (!Number.isFinite(now)) throw new Error("Invalid code retention clock");
  const allEntries = readdirSync(root, { recursive: true }).sort();
  const files = allEntries.filter(path => statSync(join(root, path)).isFile());
  const paths = new Set(files.filter(path => codePath.test(path) && !path.includes("..")));
  const blobs = new Map();
  const manifest = {};
  const embedded = new Set(embeddedJson);
  // A missing or malformed registry stops the build instead of shipping code
  // that would fall back to a live read.
  const embedJson = target => embedded.has(target)
    ? JSON.stringify(JSON.parse(readFileSync(join(root, target), "utf8")))
    : null;
  for (const path of paths) {
    let body = template(path, readFileSync(join(root, path), "utf8"), paths, cartoKey, embedJson);
    if (path.endsWith(".css") && !path.startsWith("vendor/")) {
      body = minifyCss(body);
    }
    manifest[path] = digest(body);
    blobs.set(manifest[path], body);
  }
  const version = digest(JSON.stringify(manifest));
  const prefix = codePrefix + version;
  // Start the grace period on replacement, even for a long-lived deploy.
  // Deduplicate unchanged source across all generations in the handoff, and
  // keep retained generations bounded by both generation count and total
  // Cloudflare Pages file budget so rapid merges cannot exceed 20,000 files.
  const generationLimit = Math.max(1, Number(maxGenerations) || 1);
  const fileLimit = Number.isFinite(maxFiles) ? maxFiles : Infinity;
  const codeRootName = codePrefix.replace(/^\/+/, "");
  const existingBaseFiles = files.filter(path => !path.startsWith(codeRootName) && path !== archive).length;
  let projectedFiles = existingBaseFiles + paths.size + 1; // +1 for static-code-history.bin
  const generations = [{ version, manifest }];
  if (previous) {
    const [older, bodies] = JSON.parse(gunzipSync(previous, { maxOutputLength: 128 << 20 }));
    if (!older.length) throw new Error("Empty code archive");
    for (const old of older) {
      const until = old.until ?? now + 26 * 3600_000;
      if (old.version === version || until <= now) continue;
      if (digest(JSON.stringify(old.manifest)) !== old.version) throw new Error("Invalid code manifest");
      const oldFileCount = Object.keys(old.manifest).length;
      if (generations.length >= generationLimit) break;
      if (projectedFiles + oldFileCount > fileLimit) continue;
      generations.push({ ...old, until });
      projectedFiles += oldFileCount;
      for (const hash of Object.values(old.manifest)) {
        if (blobs.has(hash)) continue;
        if (digest(bodies[hash]) !== hash) throw new Error("Invalid archived code");
        blobs.set(hash, bodies[hash]);
      }
    }
  }
  for (const generation of generations) {
    const base = codePrefix + generation.version;
    for (const [path, hash] of Object.entries(generation.manifest)) {
      if (!codePath.test(path) || path.includes("..")) throw new Error("Invalid code path");
      const output = join(root, base, path);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, blobs.get(hash).replaceAll(marker, base));
    }
  }
  writeFileSync(join(root, archive), gzipSync(JSON.stringify([generations, Object.fromEntries(blobs)])));
  const edge = join(root, "pages_edge.mjs");
  const source = readFileSync(edge, "utf8");
  if (!source.includes('"__STATIC_CODE_PATHS__"')) throw new Error("Missing edge code marker");
  writeFileSync(edge, source.replace('"__STATIC_CODE_PATHS__"', JSON.stringify([prefix, ...paths])));
  for (const path of files.filter(path => path.endsWith(".html"))) {
    const file = join(root, path);
    const html = readFileSync(file, "utf8");
    const stamped = stampDocument(html, prefix, paths, "/" + path);
    if (html !== stamped) writeFileSync(file, stamped);
  }
  return prefix;
}
