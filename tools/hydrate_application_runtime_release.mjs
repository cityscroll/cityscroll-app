#!/usr/bin/env node
// Restore the pinned compiled application runtime into a disposable site directory.
// The pin holds only content-hashed chunks, whose bytes never change under a
// name. The build's manifest.json is not pinned: every newer build rewrites it.
// The hydrator checks every digest, refuses any other path, and never publishes.
// --check-served reads every pinned chunk from the live site, past any cache.
import { pinnedObject } from "./lib/pinned_object_cache.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PIN_SCHEMA = "cityscroll.application_runtime_release_pin.v1";
export const RECEIPT_SCHEMA = "cityscroll.application_runtime_release_receipt.v1";
export const DEFAULT_PIN = "ops/application-runtime-release-pin.json";
export const DEFAULT_RECEIPT = ".artifacts/application-runtime-release-receipt.json";
export const RUNTIME_PREFIX = "wincitywork/assets/application-runtime/";
const CHUNK_NAME = /^chunks\/[\w-]+-[A-Z0-9]{8}\.mjs$/;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function assertSafeRuntimePath(repoPath) {
  const cleaned = String(repoPath || "").replaceAll("\\", "/");
  const parts = cleaned.split("/");
  if (!cleaned.startsWith(RUNTIME_PREFIX) || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`refusing application runtime path: ${repoPath}`);
  }
  return cleaned;
}

function assertPinnedChunkPath(repoPath) {
  const path = assertSafeRuntimePath(repoPath);
  if (!CHUNK_NAME.test(path.slice(RUNTIME_PREFIX.length))) {
    throw dataError(`${path} is not a content-hashed chunk, so its bytes cannot be pinned`);
  }
  return path;
}

export function runtimeOverlayPath(siteDir, repoPath) {
  const cleaned = assertSafeRuntimePath(repoPath);
  const root = resolve(siteDir);
  const dest = resolve(root, cleaned);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (dest !== root && !dest.startsWith(prefix)) {
    throw usageError(`application runtime overlay escapes the site directory: ${repoPath}`);
  }
  return dest;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function usageError(message) {
  const error = new Error(message);
  error.code = "usage";
  return error;
}

function dataError(message) {
  const error = new Error(message);
  error.code = "data_condition";
  return error;
}

async function fetchBytes(fetchImpl, url) {
  let response;
  try {
    response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  } catch {
    return null;
  }
  if (!response) return null;
  const status = Number.isInteger(response.status) ? response.status : (response.ok ? 200 : 0);
  let body = Buffer.alloc(0);
  if (status === 200) {
    if (typeof response.arrayBuffer === "function") body = Buffer.from(await response.arrayBuffer());
    else if (response.body) body = Buffer.from(response.body);
  }
  return { status, headers: response.headers, body };
}

export async function readPinnedFile(fetchImpl, origin, _dataset, file) {
  const path = assertPinnedChunkPath(file.path);
  const expected = String(file.sha256 || "");
  if (!/^[a-f0-9]{64}$/.test(expected)) throw dataError(`invalid pin digest for ${path}`);
  if (!Number.isInteger(file.bytes) || file.bytes < 0) throw dataError(`invalid pin length for ${path}`);
  const urlPath = String(file.url || `/${path}`);
  if (!urlPath.startsWith(`/${RUNTIME_PREFIX}`)) throw dataError(`application runtime url leaves the asset prefix: ${urlPath}`);
  const hit = await fetchBytes(fetchImpl, `${origin}${urlPath}`);
  if (hit?.status !== 200) throw dataError(`application runtime unreadable for ${path}`);
  if (hit.body.length !== file.bytes || sha256(hit.body) !== expected) {
    throw dataError(`application runtime path ${path} bytes do not match the pin`);
  }
  return { path, bytes: hit.body, source: "path", sha256: expected };
}

/** One read, tried again when the site does not answer. A clear answer such as 404 is final. */
async function fetchServed(fetchImpl, url, attempts, retryDelayMs) {
  const hit = await fetchBytes(fetchImpl, url);
  if ((hit && hit.status < 500) || attempts <= 1) return hit;
  await new Promise((done) => setTimeout(done, retryDelayMs));
  return fetchServed(fetchImpl, url, attempts - 1, retryDelayMs);
}

/** Read every pinned chunk from the live site and fail on any it no longer serves. */
export async function checkServedRuntime({ pin, origin = null, fetchImpl = globalThis.fetch, attempts = 3, retryDelayMs = 2000 } = {}) {
  if (pin?.schema !== PIN_SCHEMA) throw dataError(`unexpected application runtime pin schema: ${pin?.schema}`);
  if (!pin.files?.length) throw dataError("the application runtime pin names no chunks");
  const base = String(origin || pin.origin || "https://cityscroll.org").replace(/\/$/, "");
  const problems = [];
  for (const file of pin.files) {
    const path = assertPinnedChunkPath(file.path);
    const hit = await fetchServed(fetchImpl, `${base}/${path}`, attempts, retryDelayMs);
    const name = path.slice(RUNTIME_PREFIX.length);
    if (!hit) problems.push(`${name}: no answer`);
    else if (hit.status !== 200) problems.push(`${name}: ${hit.status}`);
    else if (hit.body.length !== file.bytes || sha256(hit.body) !== file.sha256) problems.push(`${name}: differs from the pin`);
  }
  if (problems.length) {
    throw dataError(`the live site does not serve ${problems.length} of ${pin.files.length} pinned app scripts: ${problems.join("; ")}`);
  }
  return { checked: pin.files.length, bundle_sha256: pin.bundle_sha256 };
}

function writeOverlay(siteDir, file) {
  const dest = runtimeOverlayPath(siteDir, file.path);
  if (existsSync(dest)) {
    const current = readFileSync(dest);
    if (current.length === file.bytes.length && sha256(current) === file.sha256) return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, file.bytes);
}

export async function hydrateApplicationRuntimeRelease({
  root,
  pinPath = DEFAULT_PIN,
  origin = null,
  disposableTree = false,
  fetchImpl = globalThis.fetch,
  mode = origin ? "live" : undefined,
  cacheDir,
  receiptOut = DEFAULT_RECEIPT,
  overlaySiteDir = "",
} = {}) {
  if (!root) throw usageError("source dir is required");
  if (!disposableTree) {
    throw usageError("hydrate_application_runtime_release requires --disposable-tree (it writes a disposable site tree)");
  }
  const pin = JSON.parse(readFileSync(resolve(root, pinPath), "utf8"));
  if (pin.schema !== PIN_SCHEMA) throw dataError(`unexpected application runtime pin schema: ${pin.schema}`);
  const base = String(origin || pin.origin || "https://cityscroll.org").replace(/\/$/, "");
  const siteDir = resolve(root, overlaySiteDir || "_site");
  const placed = [];
  for (const file of pin.files || []) {
    const path = assertPinnedChunkPath(file.path);
    const expected = String(file.sha256 || "");
    const dest = runtimeOverlayPath(siteDir, path);
    if (existsSync(dest)) {
      const local = readFileSync(dest);
      if (/^[a-f0-9]{64}$/.test(expected) && local.length === file.bytes && sha256(local) === expected) {
        placed.push({ path, bytes: local, source: "local", sha256: expected });
        continue;
      }
    }
    const fetched = await pinnedObject({ ...file, path },
      () => readPinnedFile(fetchImpl, base, null, file), { mode, cacheDir });
    if (fetched.sha256 !== expected || fetched.bytes.length !== file.bytes) {
      throw dataError(`application runtime path ${path} bytes do not match the pin`);
    }
    placed.push(fetched);
  }
  for (const file of placed) writeOverlay(siteDir, file);
  const sources = {};
  for (const file of placed) sources[file.source] = (sources[file.source] || 0) + 1;
  const receipt = {
    schema: RECEIPT_SCHEMA,
    mode: "pin",
    file_count: placed.length,
    bytes: placed.reduce((sum, file) => sum + file.bytes.length, 0),
    bundle_sha256: pin.bundle_sha256,
    sources,
    overlay_site_dir: overlaySiteDir || "_site",
  };
  const receiptPath = join(root, receiptOut);
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function parseArgs(argv) {
  const args = { disposableTree: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--disposable-tree") args.disposableTree = true;
    else if (token === "--check-served") args.checkServed = true;
    else if (token === "--source-dir") args.sourceDir = argv[++i];
    else if (token === "--pin") args.pin = argv[++i];
    else if (token === "--origin") args.origin = argv[++i];
    else if (token === "--receipt-out") args.receiptOut = argv[++i];
    else if (token === "--overlay-site-dir") args.overlaySiteDir = argv[++i];
    else throw usageError(`unknown argument: ${token}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.checkServed) {
    const pin = JSON.parse(readFileSync(resolve(args.sourceDir || ROOT, args.pin || DEFAULT_PIN), "utf8"));
    const served = await checkServedRuntime({ pin, origin: args.origin });
    console.log(`application runtime: the live site serves all ${served.checked} pinned chunks`);
    return;
  }
  const receipt = await hydrateApplicationRuntimeRelease({
    root: resolve(args.sourceDir || ROOT),
    pinPath: args.pin,
    origin: args.origin,
    disposableTree: args.disposableTree,
    receiptOut: args.receiptOut,
    overlaySiteDir: args.overlaySiteDir,
  });
  console.log(`application runtime release: ${receipt.file_count} files, ${receipt.bytes} bytes, ${JSON.stringify(receipt.sources)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = error.code === "usage" ? 2 : 1;
  });
}
