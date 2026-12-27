#!/usr/bin/env node
// Restore the pinned organization, entity, and geography cohort into a disposable checkout.
// Each dataset keeps its own verified release. The hydrator prefers the
// content-addressed object route and falls back to the channel path, and it
// refuses bytes whose digest does not match the pin. It never publishes.
import { pinnedObject } from "./lib/pinned_object_cache.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PUBLISHED_ACQUISITION_SOURCES,
  readPublishedAcquisition,
  readVerifiedSbsDirectory,
} from "./lib/published_source_acquisition.mjs";
import { splicePinDataset } from "./lib/linked_release_generation.mjs";

export const PIN_SCHEMA = "cityscroll.org_entity_geo_release_pin.v1";
export const RECEIPT_SCHEMA = "cityscroll.org_entity_geo_release_input_receipt.v1";
export const DEFAULT_PIN = "ops/first-class-refresh/org-entity-geo-release-pin.json";
export const BASELINE_DIR = ".artifacts/org-entity-geo-release-baseline";
export const DEFAULT_RECEIPT = ".artifacts/org-entity-geo-release-input-receipt.json";
const FIXTURE_ROOT = "test/fixtures/org-entity-geo";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function assertSafeRepoPath(repoPath) {
  const cleaned = String(repoPath || "").replaceAll("\\", "/");
  const parts = cleaned.split("/");
  if (!cleaned.startsWith("site/data/") || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`refusing org-entity-geo path: ${repoPath}`);
  }
  return cleaned;
}

export function publicDataPath(repoPath) {
  const cleaned = assertSafeRepoPath(repoPath);
  return `/${cleaned.slice("site/".length)}`;
}

// Pages does not upload this cohort. Browser checks still read it from the
// built site directory, so the overlay copies the same pinned bytes there.
export function orgEntityGeoOverlayPath(siteDir, repoPath) {
  const cleaned = assertSafeRepoPath(repoPath);
  const relative = cleaned.slice("site/".length);
  const root = resolve(siteDir);
  const dest = resolve(root, relative);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (dest !== root && !dest.startsWith(prefix)) {
    throw usageError(`org-entity-geo overlay escapes the site directory: ${repoPath}`);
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

function headerGet(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name);
  return found ? String(headers[found]) : "";
}

function headerIsR2(headers) {
  const plane = headerGet(headers, "x-cityscroll-data-plane").toLowerCase();
  return plane === "r2" || plane === "r2-group-head";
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

function writeBytes(root, relativePath, bytes) {
  const dest = join(root, relativePath);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, bytes);
}

function ensureBaseline(root, baselineDir, relativePath, bytes, digest) {
  const dest = join(root, baselineDir, relativePath);
  if (existsSync(dest)) {
    const current = readFileSync(dest);
    if (current.length === bytes.length && sha256(current) === digest) return;
  }
  writeBytes(root, join(baselineDir, relativePath), bytes);
}

export async function readPinnedFile(fetchImpl, origin, dataset, file) {
  const path = assertSafeRepoPath(file.path);
  const expected = String(file.sha256 || "");
  if (!/^[a-f0-9]{64}$/.test(expected)) throw dataError(`invalid pin digest for ${path}`);
  if (!Number.isInteger(file.bytes) || file.bytes < 0) throw dataError(`invalid pin length for ${path}`);
  const objectHit = await fetchBytes(fetchImpl, `${origin}/data/objects/${expected}`);
  if (objectHit?.status === 200 && headerIsR2(objectHit.headers)
    && objectHit.body.length === file.bytes && sha256(objectHit.body) === expected) {
    return { path, bytes: objectHit.body, source: "object", sha256: expected };
  }
  const pathHit = await fetchBytes(fetchImpl, `${origin}${publicDataPath(path)}`);
  if (pathHit?.status !== 200) throw dataError(`org-entity-geo release unreadable for ${path}`);
  if (!headerIsR2(pathHit.headers)) throw dataError(`org-entity-geo path ${path} was not served by the data plane`);
  const release = headerGet(pathHit.headers, "x-cityscroll-data-release");
  const expectedRelease = `${dataset.dataset_id}@${dataset.release_id}`;
  if (!release.startsWith(expectedRelease)) {
    throw dataError(`org-entity-geo path ${path} release ${release || "(missing)"} does not match pin ${expectedRelease}`);
  }
  if (pathHit.body.length !== file.bytes || sha256(pathHit.body) !== expected) {
    throw dataError(`org-entity-geo path ${path} bytes do not match the pin`);
  }
  return { path, bytes: pathHit.body, source: "path", sha256: expected };
}

// The scheduled publication is authoritative. Adopt a newer SBS generation
// only after its served manifest and every member verify against one release.
export async function advanceServedSbsPin({ root, pinPath = DEFAULT_PIN, origin, fetchImpl = globalThis.fetch }) {
  const { datasetId } = PUBLISHED_ACQUISITION_SOURCES["sbs-certified-business-list"];
  const { MANIFEST_PATH } = await import("../warehouse/lib/sbs_certified_business_directory.mjs");
  const publicPath = "site/" + MANIFEST_PATH;
  const path = resolve(root, pinPath);
  const pinText = readFileSync(path, "utf8");
  const pin = JSON.parse(pinText);
  const prior = pin.datasets?.find((dataset) => dataset.dataset_id === datasetId);
  const priorFile = prior?.files.find((file) => file.path === publicPath);
  if (pin.schema !== PIN_SCHEMA || !priorFile) throw dataError("missing SBS release pin");
  const base = origin || pin.origin || "https://cityscroll.org";
  const active = await readPublishedAcquisition({
    public_artifact_path: publicPath,
    source_contract_id: "sbs-certified-business-list",
  }, datasetId, { origin: base, fetchImpl });
  if (!active?.receipt) throw dataError("could not verify the served SBS release");
  if (active.digest === priorFile.sha256) return false;
  const baseline = await readPinnedFile(fetchImpl, base.replace(/\/$/, ""), prior, priorFile);
  const priorCollected = Date.parse(JSON.parse(baseline.bytes.toString("utf8")).collected_at);
  if (!Number.isFinite(priorCollected)) throw dataError("SBS pin has no collection timestamp");
  if (Date.parse(active.receipt.observed_at) <= priorCollected) return false;

  const files = await readVerifiedSbsDirectory(active, { origin: base, fetchImpl });
  const next = splicePinDataset(pinText, datasetId, {
    ...prior,
    release_id: active.release.slice(datasetId.length + 1),
    files: [...files].map(([member, bytes]) => ({
      path: "site/" + member, sha256: sha256(bytes), bytes: bytes.length,
    })),
  });
  if (!next) throw dataError("could not replace the SBS pin row");
  for (const [member, bytes] of files) writeBytes(root, "site/" + member, bytes);
  writeFileSync(path, next);
  return true;
}

export async function hydrateOrgEntityGeoRelease({
  root,
  pinPath = DEFAULT_PIN,
  origin = null,
  fixtures = false,
  disposableTree = false,
  fetchImpl = globalThis.fetch,
  mode = origin ? "live" : undefined,
  cacheDir,
  receiptOut = DEFAULT_RECEIPT,
  baselineDir = BASELINE_DIR,
  fixtureRoot = FIXTURE_ROOT,
  overlaySiteDir = "",
} = {}) {
  if (!root) throw usageError("source dir is required");
  if (!fixtures && !disposableTree) {
    throw usageError("hydrate_org_entity_geo_release requires --disposable-tree (it replaces checkout bytes)");
  }
  const placed = [];
  if (fixtures) {
    const manifestPath = join(resolve(root, fixtureRoot), "fixture-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const entry of manifest.files || []) {
      const path = assertSafeRepoPath(entry.path);
      const bytes = readFileSync(join(resolve(root, fixtureRoot), entry.fixture));
      placed.push({
        path,
        bytes,
        dataset_id: entry.dataset_id || "fixtures",
        release_id: "fixtures",
        source: "fixtures",
        sha256: sha256(bytes),
      });
    }
  } else {
    const pin = JSON.parse(readFileSync(resolve(root, pinPath), "utf8"));
    if (pin.schema !== PIN_SCHEMA) throw dataError(`unexpected org-entity-geo pin schema: ${pin.schema}`);
    const base = String(origin || pin.origin || "https://cityscroll.org").replace(/\/$/, "");
    for (const dataset of pin.datasets || []) {
      if (!dataset?.dataset_id || !dataset?.release_id) throw dataError("org-entity-geo pin dataset is missing an id");
      for (const file of dataset.files || []) {
        const path = assertSafeRepoPath(file.path);
        const expected = String(file.sha256 || "");
        const dest = join(root, path);
        if (existsSync(dest)) {
          const local = readFileSync(dest);
          if (/^[a-f0-9]{64}$/.test(expected) && local.length === file.bytes && sha256(local) === expected) {
            placed.push({
              path,
              bytes: local,
              dataset_id: dataset.dataset_id,
              release_id: dataset.release_id,
              source: "local",
              sha256: expected,
            });
            continue;
          }
        }
        const fetched = await pinnedObject({ ...file, path },
          () => readPinnedFile(fetchImpl, base, dataset, file), { mode, cacheDir });
        placed.push({ ...fetched, dataset_id: dataset.dataset_id, release_id: dataset.release_id });
      }
    }
  }

  for (const file of placed) {
    const dest = join(root, file.path);
    if (!existsSync(dest) || readFileSync(dest).length !== file.bytes.length || sha256(readFileSync(dest)) !== file.sha256) {
      writeBytes(root, file.path, file.bytes);
    }
    ensureBaseline(root, baselineDir, file.path, file.bytes, file.sha256);
    if (overlaySiteDir) {
      const overlayDest = orgEntityGeoOverlayPath(resolve(root, overlaySiteDir), file.path);
      if (!existsSync(overlayDest) || readFileSync(overlayDest).length !== file.bytes.length || sha256(readFileSync(overlayDest)) !== file.sha256) {
        mkdirSync(dirname(overlayDest), { recursive: true });
        writeFileSync(overlayDest, file.bytes);
      }
    }
  }

  const sources = {};
  for (const file of placed) sources[file.source] = (sources[file.source] || 0) + 1;
  const byDataset = new Map();
  for (const file of placed) {
    const row = byDataset.get(file.dataset_id) || { dataset_id: file.dataset_id, release_id: file.release_id, file_count: 0 };
    row.file_count += 1;
    byDataset.set(file.dataset_id, row);
  }
  const receipt = {
    schema: RECEIPT_SCHEMA,
    mode: fixtures ? "fixtures" : "pin",
    file_count: placed.length,
    bytes: placed.reduce((sum, file) => sum + file.bytes.length, 0),
    sources,
    datasets: [...byDataset.values()],
  };
  const receiptPath = join(root, receiptOut);
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function parseArgs(argv) {
  const args = { fixtures: false, disposableTree: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--fixtures") args.fixtures = true;
    else if (token === "--disposable-tree") args.disposableTree = true;
    else if (token === "--advance-served-sbs-pin") args.advanceSbsPin = true;
    else if (token === "--source-dir") args.sourceDir = argv[++i];
    else if (token === "--pin") args.pin = argv[++i];
    else if (token === "--origin") args.origin = argv[++i];
    else if (token === "--receipt-out") args.receiptOut = argv[++i];
    else if (token === "--fixture-root") args.fixtureRoot = argv[++i];
    else if (token === "--overlay-site-dir") args.overlaySiteDir = argv[++i];
    else if (token === "--dataset") args.datasetId = argv[++i] || "";
    else throw usageError(`unknown argument: ${token}`);
  }
  if (args.datasetId === "") throw usageError("--dataset requires a dataset id");
  return args;
}

// Restore one pinned dataset without touching the rest of the cohort. The
// subset pin and its baseline live under .artifacts so the full-cohort
// baseline stays exactly what a full hydration wrote.
export function writeSingleDatasetPin(root, pinPath, datasetId) {
  const pin = JSON.parse(readFileSync(resolve(root, pinPath), "utf8"));
  if (pin.schema !== PIN_SCHEMA) throw dataError(`unexpected org-entity-geo pin schema: ${pin.schema}`);
  const matches = (pin.datasets || []).filter((entry) => entry?.dataset_id === datasetId);
  if (matches.length !== 1 || !matches[0].files?.length) {
    throw dataError(`pin does not name exactly one non-empty dataset ${datasetId}`);
  }
  const subsetPin = `.artifacts/org-entity-geo-release-pin.${datasetId}.json`;
  writeBytes(root, subsetPin, `${JSON.stringify({ ...pin, datasets: matches }, null, 2)}\n`);
  return { pinPath: subsetPin, baselineDir: `${BASELINE_DIR}.${datasetId}` };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = resolve(args.sourceDir || ROOT);
  if (args.advanceSbsPin) {
    if (!args.disposableTree || args.fixtures) throw usageError("SBS pin advancement requires a disposable release checkout");
    if (args.datasetId) throw usageError("SBS pin advancement hydrates the full cohort");
    const advanced = await advanceServedSbsPin({ root, pinPath: args.pin, origin: args.origin });
    console.log(advanced ? "Advanced the SBS pin to the verified served release." : "The SBS pin is current.");
    return;
  }
  if (args.datasetId && (args.fixtures || !args.disposableTree)) {
    throw usageError("--dataset requires a release pin and --disposable-tree");
  }
  const subset = args.datasetId ? writeSingleDatasetPin(root, args.pin || DEFAULT_PIN, args.datasetId) : null;
  const receipt = await hydrateOrgEntityGeoRelease({
    root,
    pinPath: subset?.pinPath || args.pin || DEFAULT_PIN,
    ...(subset ? { baselineDir: subset.baselineDir } : {}),
    origin: args.origin || null,
    fixtures: args.fixtures,
    disposableTree: args.disposableTree,
    receiptOut: args.receiptOut || DEFAULT_RECEIPT,
    fixtureRoot: args.fixtureRoot || FIXTURE_ROOT,
    overlaySiteDir: args.overlaySiteDir || "",
  });
  console.log(`org-entity-geo release hydration: ${receipt.mode} files=${receipt.file_count} bytes=${receipt.bytes}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exit(error?.code === "usage" ? 2 : error?.code === "data_condition" ? 3 : 1);
  });
}
