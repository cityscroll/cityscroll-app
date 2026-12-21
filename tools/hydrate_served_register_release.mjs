#!/usr/bin/env node
// Restore a bulk entity register (manifest plus shards) from the release the
// public data plane currently serves into a disposable checkout.
//
// The entity_geo cohort publishes every register it serves from the
// refresh workspace. The IRS exempt-organization register is rebuilt only from
// an acquired IRS file that the scheduled refresh does not download, so a fresh
// workspace would offer the publisher no IRS register at all. This hydrator
// copies the served release instead. It reads the served manifest once, takes
// the release id from that one response, and accepts each shard only when its
// bytes match the digest and length that manifest lists. Shards come from the
// content-addressed object route, falling back to the channel path only when
// that path names the same release. The new tree is staged beside the target
// and swapped in whole, so a failed read leaves the previous tree untouched.
// It never publishes and never contacts the register's publisher.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RECEIPT_SCHEMA = "cityscroll.served_register_hydration_receipt.v1";
export const MANIFEST_SCHEMA = "cityscroll.register_shards_manifest.v1";
export const DEFAULT_RECEIPT = ".artifacts/served-register-hydration-receipt.json";
export const DEFAULT_ORIGIN = "https://cityscroll.org";

// Register name -> served dataset id and site directory. These are the three
// register members of the entity_geo cohort release group.
export const SERVED_REGISTERS = Object.freeze({
  irs_eo_bmf_ny: Object.freeze({ datasetId: "irs-eo-bmf-ny", dir: "site/data/irs_eo_bmf_ny" }),
  nys_dol_contractor_registry: Object.freeze({
    datasetId: "nys-dol-contractor-registry",
    dir: "site/data/nys_dol_contractor_registry",
  }),
  nyc_sca_prequalified_firms: Object.freeze({
    datasetId: "nyc-sca-prequalified-firms",
    dir: "site/data/nyc_sca_prequalified_firms",
  }),
});

const SHARD_NAME = /^[a-z0-9][a-z0-9_-]*\.json$/;
const DIGEST = /^[a-f0-9]{64}$/;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isShardFileName(value) {
  return SHARD_NAME.test(value);
}

function isHexDigest(value) {
  return DIGEST.test(value);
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

function servedByDataPlane(headers) {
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

export function resolveRegister(name) {
  const register = SERVED_REGISTERS[name];
  if (!register) {
    throw usageError(`unknown register '${name}'; expected one of: ${Object.keys(SERVED_REGISTERS).join(", ")}`);
  }
  return { name, ...register };
}

/** Validate a served register manifest and return its shard list. */
export function validateServedManifest(manifest, register) {
  if (!manifest || typeof manifest !== "object") throw dataError(`${register.name} manifest is not an object`);
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw dataError(`${register.name} manifest schema ${manifest.schema || "(missing)"} is not ${MANIFEST_SCHEMA}`);
  }
  if (manifest.register !== register.name) {
    throw dataError(`${register.name} manifest names register ${manifest.register || "(missing)"}`);
  }
  if (!manifest.collected_at || Number.isNaN(Date.parse(manifest.collected_at))) {
    throw dataError(`${register.name} manifest has no collected_at`);
  }
  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) {
    throw dataError(`${register.name} manifest lists no shards`);
  }
  const seen = new Set();
  for (const shard of manifest.shards) {
    const name = String(shard?.path || "");
    if (!isShardFileName(name) || name === "manifest.json") throw dataError(`${register.name} manifest lists unsafe shard ${name}`);
    if (seen.has(name)) throw dataError(`${register.name} manifest lists shard ${name} twice`);
    seen.add(name);
    if (!isHexDigest(String(shard.sha256 || ""))) throw dataError(`${register.name} shard ${name} has no digest`);
    if (!Number.isInteger(shard.bytes) || shard.bytes < 0) throw dataError(`${register.name} shard ${name} has no length`);
  }
  return manifest.shards;
}

function readLocalManifest(dir) {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  try {
    return { bytes, manifest: JSON.parse(bytes.toString("utf8")) };
  } catch {
    return { bytes, manifest: null };
  }
}

function localShardMatches(dir, shard) {
  const path = join(dir, shard.path);
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  return bytes.length === shard.bytes && sha256(bytes) === shard.sha256 ? bytes : null;
}

/** True when the tree holds exactly the shards its manifest lists, each matching its digest. */
function localTreeComplete(dir, manifest) {
  let shards;
  try {
    shards = validateServedManifest(manifest, { name: manifest?.register || "" });
  } catch {
    return false;
  }
  return shards.every((shard) => localShardMatches(dir, shard) !== null);
}

async function readServedShard(fetchImpl, origin, register, release, shard) {
  const objectHit = await fetchBytes(fetchImpl, `${origin}/data/objects/${shard.sha256}`);
  if (objectHit?.status === 200 && servedByDataPlane(objectHit.headers)
    && objectHit.body.length === shard.bytes && sha256(objectHit.body) === shard.sha256) {
    return { bytes: objectHit.body, source: "object" };
  }
  const publicPath = `/${register.dir.slice("site/".length)}/${shard.path}`;
  const pathHit = await fetchBytes(fetchImpl, `${origin}${publicPath}`);
  if (pathHit?.status !== 200) throw dataError(`${register.name} shard ${shard.path} is unreadable`);
  if (!servedByDataPlane(pathHit.headers)) throw dataError(`${register.name} shard ${shard.path} was not served by the data plane`);
  const shardRelease = headerGet(pathHit.headers, "x-cityscroll-data-release");
  if (shardRelease !== release) {
    throw dataError(`${register.name} shard ${shard.path} release ${shardRelease || "(missing)"} is not the manifest release ${release}`);
  }
  if (pathHit.body.length !== shard.bytes || sha256(pathHit.body) !== shard.sha256) {
    throw dataError(`${register.name} shard ${shard.path} bytes do not match the served manifest`);
  }
  return { bytes: pathHit.body, source: "path" };
}

/**
 * Hydrate one register from the served release.
 *
 * Actions: `current` (the tree already equals the served release),
 * `kept_newer_local` (a complete local tree collected after the served one, so
 * a fresh local rebuild is not rolled back), `skipped_present` (onlyMissing and
 * a manifest is present), or `hydrated`.
 */
export async function hydrateServedRegister({
  root,
  register: registerName,
  origin = DEFAULT_ORIGIN,
  onlyMissing = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!root) throw usageError("source dir is required");
  const register = resolveRegister(registerName);
  const dir = join(root, register.dir);
  const local = readLocalManifest(dir);
  if (onlyMissing && local) {
    return { register: register.name, dataset_id: register.datasetId, action: "skipped_present" };
  }

  const base = String(origin || DEFAULT_ORIGIN).replace(/\/$/, "");
  const manifestHit = await fetchBytes(fetchImpl, `${base}/${register.dir.slice("site/".length)}/manifest.json`);
  if (manifestHit?.status !== 200) throw dataError(`${register.name} served manifest is unreadable`);
  if (!servedByDataPlane(manifestHit.headers)) throw dataError(`${register.name} manifest was not served by the data plane`);
  const release = headerGet(manifestHit.headers, "x-cityscroll-data-release");
  if (!release.startsWith(`${register.datasetId}@`)) {
    throw dataError(`${register.name} manifest release ${release || "(missing)"} is not a ${register.datasetId} release`);
  }
  let served;
  try {
    served = JSON.parse(manifestHit.body.toString("utf8"));
  } catch {
    throw dataError(`${register.name} served manifest is not JSON`);
  }
  const shards = validateServedManifest(served, register);
  const summary = {
    register: register.name,
    dataset_id: register.datasetId,
    release,
    collected_at: served.collected_at,
    manifest_sha256: sha256(manifestHit.body),
    file_count: shards.length + 1,
    bytes: manifestHit.body.length + shards.reduce((sum, shard) => sum + shard.bytes, 0),
  };

  if (local?.manifest) {
    const sameManifest = local.bytes.equals(manifestHit.body);
    if (sameManifest && localTreeComplete(dir, local.manifest)) {
      const listedShardPaths = new Set(shards.map((shard) => shard.path));
      const extra = readdirSync(dir).filter((name) => name !== "manifest.json" && !listedShardPaths.has(name));
      if (extra.length === 0) return { ...summary, action: "current", sources: { local: summary.file_count } };
    }
    const localAt = Date.parse(local.manifest.collected_at || "");
    if (!sameManifest && local.manifest.register === register.name && localAt > Date.parse(served.collected_at)
      && localTreeComplete(dir, local.manifest)) {
      return { ...summary, action: "kept_newer_local", local_collected_at: local.manifest.collected_at };
    }
  }

  const staging = join(dirname(dir), `.${register.name}.hydrate-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const sources = { local: 0, object: 0, path: 0 };
  try {
    for (const shard of shards) {
      const reused = existsSync(dir) ? localShardMatches(dir, shard) : null;
      let bytes = reused;
      if (bytes) {
        sources.local += 1;
      } else {
        const fetched = await readServedShard(fetchImpl, base, register, release, shard);
        bytes = fetched.bytes;
        sources[fetched.source] += 1;
      }
      writeFileSync(join(staging, shard.path), bytes);
    }
    writeFileSync(join(staging, "manifest.json"), manifestHit.body);
    const previous = `${dir}.previous-${process.pid}`;
    rmSync(previous, { recursive: true, force: true });
    if (existsSync(dir)) renameSync(dir, previous);
    renameSync(staging, dir);
    rmSync(previous, { recursive: true, force: true });
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { ...summary, action: "hydrated", sources };
}

export async function hydrateServedRegisters({
  root,
  registers,
  origin = DEFAULT_ORIGIN,
  onlyMissing = false,
  disposableTree = false,
  fetchImpl = globalThis.fetch,
  receiptOut = DEFAULT_RECEIPT,
} = {}) {
  if (!disposableTree) {
    throw usageError("hydrate_served_register_release requires --disposable-tree (it replaces checkout bytes)");
  }
  if (!Array.isArray(registers) || registers.length === 0) throw usageError("name at least one --register");
  for (const name of registers) resolveRegister(name);
  const results = [];
  for (const name of registers) {
    results.push(await hydrateServedRegister({ root, register: name, origin, onlyMissing, fetchImpl }));
  }
  const receipt = {
    schema: RECEIPT_SCHEMA,
    origin: String(origin || DEFAULT_ORIGIN).replace(/\/$/, ""),
    only_missing: Boolean(onlyMissing),
    registers: results,
  };
  if (receiptOut) {
    const receiptPath = resolve(root, receiptOut);
    mkdirSync(dirname(receiptPath), { recursive: true });
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  }
  return receipt;
}

export function parseArgs(argv) {
  const args = { registers: [], onlyMissing: false, disposableTree: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--register") args.registers.push(argv[++i]);
    else if (token === "--only-missing") args.onlyMissing = true;
    else if (token === "--disposable-tree") args.disposableTree = true;
    else if (token === "--source-dir") args.sourceDir = argv[++i];
    else if (token === "--origin") args.origin = argv[++i];
    else if (token === "--receipt-out") args.receiptOut = argv[++i];
    else throw usageError(`unknown argument: ${token}`);
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = resolve(args.sourceDir || resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const receipt = await hydrateServedRegisters({
    root,
    registers: args.registers,
    origin: args.origin || DEFAULT_ORIGIN,
    onlyMissing: args.onlyMissing,
    disposableTree: args.disposableTree,
    receiptOut: args.receiptOut || DEFAULT_RECEIPT,
  });
  for (const row of receipt.registers) {
    console.log(`served register ${row.register}: ${row.action}${row.release ? ` ${row.release}` : ""}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exit(error?.code === "usage" ? 2 : error?.code === "data_condition" ? 3 : 1);
  });
}
