#!/usr/bin/env node
/**
 * Artifact-fidelity Cloudflare Pages edge worker smoke gate.
 *
 * Imports `_worker.js` directly from the built Pages upload directory (`_site`)
 * rather than from the working checkout, and exercises representative static
 * and dynamic edge routes against a Cloudflare-Pages-faithful `ASSETS` binding
 * backed exclusively by files inside `_site`.
 *
 * Why this exists:
 * - A checkout can contain hydrated or gitignored files that `site/_config.yml`
 *   excludes from the built `_site` upload artifact.
 * - Importing `_site/_worker.js` directly catches missing-module / retired-data
 *   imports (`ERR_MODULE_NOT_FOUND` -> Cloudflare Pages error 1101) and uncaught
 *   runtime Worker 500s on PR CI and pre-deploy before anything reaches production.
 * - `DATA_PLANE_FETCH` returns HTTP 503 so every route must also prove graceful
 *   degradation when external R2 data-plane reads are unavailable, with zero live
 *   network traffic.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

const FALLBACK_SHELL = "<!doctype html><html><head><title>CityScroll</title></head><body></body></html>";

function contentTypeFor(filePath) {
  return MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream";
}

function isRegularFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a request pathname strictly within `siteDir`, mirroring Cloudflare
 * Pages static asset resolution (exact file, directory index, clean-URL .html).
 */
export function resolveStaticAssetFile(siteDir, pathname) {
  const root = resolve(siteDir);
  let decoded = "/";
  try {
    decoded = decodeURIComponent(String(pathname || "/"));
  } catch {
    return null;
  }
  const rel = decoded.replace(/^\/+/, "");
  const candidates = rel
    ? [
        resolve(root, rel),
        resolve(root, rel, "index.html"),
        ...(rel.endsWith("/") ? [] : [resolve(root, `${rel}.html`)]),
      ]
    : [resolve(root, "index.html")];

  for (const candidate of candidates) {
    if (candidate !== root && !candidate.startsWith(`${root}/`)) continue;
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Cloudflare-Pages-faithful ASSETS binding backed exclusively by `siteDir`.
 * Missing paths return `index.html` with HTTP 200 (SPA fallback) unless `404.html`
 * is requested explicitly, matching real Cloudflare Pages behavior.
 */
export function createArtifactAssetsStub(siteDir) {
  const root = resolve(siteDir);
  const shellFile = isRegularFile(join(root, "index.html")) ? join(root, "index.html") : null;
  const shellBytes = shellFile ? readFileSync(shellFile) : Buffer.from(FALLBACK_SHELL, "utf8");

  return {
    async fetch(input) {
      const req = input instanceof Request ? input : new Request(String(input));
      const url = new URL(req.url);
      const hit = resolveStaticAssetFile(root, url.pathname);
      if (hit) {
        return new Response(readFileSync(hit), {
          status: 200,
          headers: { "Content-Type": contentTypeFor(hit) },
        });
      }
      return new Response(shellBytes, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  };
}

function readJsonSafe(filePath) {
  try {
    if (!isRegularFile(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function discoverSampleMeetingId(siteDir) {
  const dataDir = join(resolve(siteDir), "data");
  const indexDoc = readJsonSafe(join(dataDir, "shared_meeting_read_model.json"));
  if (!indexDoc) return "";

  const pickFromRows = (rows) => {
    if (!Array.isArray(rows)) return "";
    for (const row of rows) {
      const id = String(row?.meeting_id || row?.id || "").trim();
      if (id) return id;
    }
    return "";
  };

  const inline = pickFromRows(indexDoc.rows) || pickFromRows(indexDoc.hearings);
  if (inline) return inline;

  if (Array.isArray(indexDoc.shards)) {
    for (const shard of indexDoc.shards.slice(0, 3)) {
      const rel = String(shard?.path || "").trim();
      if (!rel) continue;
      const shardDoc = readJsonSafe(join(dataDir, rel));
      const hit = pickFromRows(shardDoc?.rows) || pickFromRows(shardDoc?.hearings);
      if (hit) return hit;
    }
  }
  return "";
}

function discoverSampleProcurementId(siteDir) {
  const dataDir = join(resolve(siteDir), "data");
  const doc = readJsonSafe(join(dataDir, "shared_procurement_read_model.json"));
  if (!doc) return "";
  const pickFromRows = (rows) => {
    if (!Array.isArray(rows)) return "";
    for (const row of rows) {
      const id = String(row?.procurement_id || row?.record_id || row?.id || "").trim();
      if (id) return id;
    }
    return "";
  };
  const inline = pickFromRows(doc.rows) || pickFromRows(doc.records);
  if (inline) return inline;
  if (Array.isArray(doc.shards)) {
    for (const shard of doc.shards.slice(0, 2)) {
      const rel = String(shard?.path || "").trim();
      if (!rel) continue;
      const shardDoc = readJsonSafe(join(dataDir, rel));
      const hit = pickFromRows(shardDoc?.rows) || pickFromRows(shardDoc?.records);
      if (hit) return hit;
    }
  }
  return "";
}

/**
 * Build the matrix of routes to exercise against `_site/_worker.js`.
 * Each route declares `allowedStatuses` (never including 5xx!).
 */
export function discoverArtifactRoutes(siteDir) {
  const routes = [
    { label: "home", path: "/", allowedStatuses: [200] },
    { label: "meetings-index", path: "/meetings/", allowedStatuses: [200] },
    { label: "contracts-index", path: "/contracts/", allowedStatuses: [200] },
    { label: "near-you", path: "/near-you/", allowedStatuses: [200] },
    { label: "vendors-directory", path: "/vendors/", allowedStatuses: [200] },
    { label: "browse-root", path: "/browse/", allowedStatuses: [200] },
    { label: "assertions-index", path: "/assertions/", allowedStatuses: [200] },
    { label: "consultations-index", path: "/consultations/", allowedStatuses: [200] },
    {
      label: "meeting-unknown-404",
      path: "/meetings/meeting%3Acity_record%3A00000000000/",
      allowedStatuses: [404],
    },
    {
      label: "district-digest-sample",
      path: "/districts/council/1/digest/",
      allowedStatuses: [200, 404],
    },
    {
      label: "committee-sample",
      path: "/committees/1/",
      allowedStatuses: [200, 404],
    },
    {
      label: "matter-sample",
      path: "/matters/1/",
      allowedStatuses: [200, 404],
    },
  ];

  const meetingId = discoverSampleMeetingId(siteDir);
  if (meetingId) {
    routes.push({
      label: "meeting-detail-sample",
      path: `/meetings/${encodeURIComponent(meetingId)}/`,
      allowedStatuses: [200],
    });
  }

  const procurementId = discoverSampleProcurementId(siteDir);
  if (procurementId) {
    routes.push({
      label: "procurement-detail-sample",
      path: `/procurements/${encodeURIComponent(procurementId)}/`,
      allowedStatuses: [200, 404],
    });
  }

  return routes;
}

/**
 * Execute `_site/_worker.js` against all discovered routes in an isolated
 * Cloudflare-Pages-faithful environment (no live network reads).
 */
export async function smokePagesEdgeArtifact({
  siteDir,
  origin = "https://cityscroll.org",
  routes = null,
} = {}) {
  const root = resolve(siteDir || "_site");
  const workerFile = join(root, "_worker.js");
  if (!isRegularFile(workerFile)) {
    return {
      ok: false,
      siteDir: root,
      error: `Built Pages worker entry not found at ${workerFile}`,
      results: [],
    };
  }

  let worker;
  try {
    // Cache-bust query ensures repeated calls in the same Node process (e.g. unit tests)
    // load each distinct artifact directory cleanly.
    const modUrl = `${pathToFileURL(workerFile).href}?smoke=${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const mod = await import(modUrl);
    worker = mod?.default;
  } catch (err) {
    return {
      ok: false,
      siteDir: root,
      error: `Failed to import built _worker.js: ${err instanceof Error ? err.message : String(err)}`,
      results: [],
    };
  }

  if (!worker || typeof worker.fetch !== "function") {
    return {
      ok: false,
      siteDir: root,
      error: "Built _worker.js does not export a default object with fetch(request, env, ctx)",
      results: [],
    };
  }

  const assets = createArtifactAssetsStub(root);
  const env = {
    ASSETS: assets,
    DATA_PLANE_FETCH: async () => new Response("data-plane unavailable in artifact smoke", { status: 503 }),
  };
  const pendingWaitUntil = [];
  const ctx = {
    waitUntil(promise) {
      pendingWaitUntil.push(Promise.resolve(promise).catch(() => {}));
    },
    passThroughOnException() {},
  };

  const targetRoutes = Array.isArray(routes) ? routes : discoverArtifactRoutes(root);
  const results = [];
  for (const route of targetRoutes) {
    const url = `${origin.replace(/\/+$/, "")}${route.path}`;
    try {
      const response = await worker.fetch(new Request(url, { method: "GET" }), env, ctx);
      const status = Number(response?.status || 0);
      const body = await response.text();
      const allowed = route.allowedStatuses || [200];
      const ok = status < 500 && allowed.includes(status) && body.length > 0;
      results.push({
        label: route.label,
        path: route.path,
        status,
        bytes: body.length,
        ok,
        error: ok
          ? ""
          : `Expected HTTP ${allowed.join("/")}, got ${status} (${body.length} bytes)`,
      });
    } catch (err) {
      results.push({
        label: route.label,
        path: route.path,
        status: 500,
        bytes: 0,
        ok: false,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    }
  }

  if (pendingWaitUntil.length) {
    await Promise.allSettled(pendingWaitUntil);
  }

  const failed = results.filter((r) => !r.ok);
  return {
    ok: failed.length === 0,
    siteDir: root,
    checkedCount: results.length,
    failedCount: failed.length,
    error: failed.length
      ? failed.map((f) => `${f.label} (${f.path}): ${f.error}`).join("; ")
      : "",
    results,
  };
}

function parseFlags(argv) {
  const out = { siteDir: "_site", json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--site-dir") out.siteDir = argv[++i];
    else if (arg === "--json") out.json = true;
  }
  return out;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const report = await smokePagesEdgeArtifact({ siteDir: flags.siteDir });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const r of report.results) {
      const mark = r.ok ? "PASS" : "FAIL";
      console.log(`[pages-edge-smoke] ${mark} ${r.label} ${r.path} -> HTTP ${r.status} (${r.bytes} bytes)${r.error ? ` — ${r.error}` : ""}`);
    }
    if (report.ok) {
      console.log(`[pages-edge-smoke] OK: ${report.checkedCount} artifact edge routes passed against ${report.siteDir}`);
    } else {
      console.error(`[pages-edge-smoke] FAILED: ${report.error}`);
    }
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exitCode = 1;
  });
}
