#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { HOLD_PINNED_OUTPUTS, pinnedReleasePaths } from "./lib/gated_release_outputs.mjs";

const SCHEMA = "cityscroll.derived_json_build_receipt.v1";
const INCREMENTAL_CACHE_SCHEMA = "cityscroll.derived_json_incremental_cache.v1";

function parseArgs(argv) {
  const args = { sourceDir: ".", receipt: null, timingReceipt: null, incrementalCache: null, validateOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--source-dir") args.sourceDir = argv[++index];
    else if (arg === "--receipt") args.receipt = argv[++index];
    else if (arg === "--timing-receipt") args.timingReceipt = argv[++index];
    else if (arg === "--incremental-cache") args.incrementalCache = argv[++index];
    else if (arg === "--validate-only") args.validateOnly = true;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  return args;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function absolute(sourceDir, path) {
  return resolve(sourceDir, path);
}

function fileHash(sourceDir, path) {
  const target = absolute(sourceDir, path);
  return sha256(readFileSync(target));
}

function assertFile(sourceDir, path, label) {
  try {
    if (!statSync(absolute(sourceDir, path)).isFile()) throw new Error("not a file");
  } catch (error) {
    throw new Error(`${label} missing: ${path} (${error.message})`);
  }
}

function familySourcePaths(sourceDir, family) {
  const sources = [...family.source_paths];
  for (const { path, shard_root: root } of family.source_shard_manifests ?? []) {
    const manifest = readJson(absolute(sourceDir, path));
    if (!Array.isArray(manifest.shards) || !manifest.shards.length) {
      throw new Error(`source manifest has no shards: ${path}`);
    }
    sources.push(path);
    const shardRoot = absolute(sourceDir, root);
    for (const shard of manifest.shards) {
      if (typeof shard?.path !== "string") throw new Error(`source manifest is missing a shard path: ${path}`);
      const localPath = relative(shardRoot, resolve(shardRoot, shard.path));
      if (!localPath || localPath === ".." || localPath.startsWith(`..${sep}`) || isAbsolute(shard.path)) {
        throw new Error(`source manifest shard must be relative to ${root}: ${shard.path}`);
      }
      sources.push(join(root, localPath));
    }
  }
  return sources;
}

function assertSourceSnapshot(sourceDir, manifest) {
  const snapshot = manifest.source_snapshot;
  if (!snapshot?.path || !snapshot.sha256) throw new Error("source snapshot declaration is incomplete");
  assertFile(sourceDir, snapshot.path, "source snapshot");
  const actualHash = fileHash(sourceDir, snapshot.path);
  if (actualHash !== snapshot.sha256) {
    throw new Error(`source snapshot is stale: ${snapshot.path} hash ${actualHash} != ${snapshot.sha256}`);
  }

  const sourceManifest = readJson(absolute(sourceDir, snapshot.path));
  const updatedAt = Date.parse(sourceManifest.updated_at || "");
  const maxAgeDays = Number(snapshot.max_age_days);
  if (!Number.isFinite(updatedAt) || !Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    throw new Error("source snapshot freshness metadata is missing or invalid");
  }
  if (Date.now() - updatedAt > maxAgeDays * 24 * 60 * 60 * 1000) {
    throw new Error(`source snapshot is stale by age: ${snapshot.path}`);
  }
  for (const receipt of snapshot.required_receipts || []) {
    assertFile(sourceDir, receipt, "source snapshot receipt");
    const expectedHash = snapshot.required_receipt_hashes?.[receipt];
    if (!expectedHash) throw new Error(`source snapshot receipt hash is missing: ${receipt}`);
    const actualReceiptHash = fileHash(sourceDir, receipt);
    if (actualReceiptHash !== expectedHash) {
      throw new Error(`source snapshot receipt is stale: ${receipt} hash ${actualReceiptHash} != ${expectedHash}`);
    }
  }
  const loaded = sourceManifest.loaded || [];
  if (!Array.isArray(loaded) || !loaded.length) throw new Error("source snapshot has no loaded datasets");
  for (const receipt of snapshot.required_receipts || []) {
    if (!loaded.some((entry) => entry.proof_receipt === receipt)) {
      throw new Error(`source snapshot does not retain required receipt: ${receipt}`);
    }
  }
  return { path: snapshot.path, sha256: actualHash, updated_at: sourceManifest.updated_at };
}

function filesUnder(sourceDir, path) {
  const target = absolute(sourceDir, path);
  const stat = statSync(target);
  if (stat.isFile()) return [path];
  const files = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(sourceDir, child));
    else if (entry.isFile()) files.push(child);
  }
  return files.sort();
}

function outputHashes(sourceDir, paths) {
  return paths.flatMap((path) => filesUnder(sourceDir, path)).map((path) => ({
    path: path.replaceAll("\\", "/"),
    sha256: fileHash(sourceDir, path),
    bytes: readFileSync(absolute(sourceDir, path)).byteLength,
  }));
}

function run(sourceDir, tool, args = [], { stdio = "inherit", explainFailure = false } = {}) {
  const command = process.execPath;
  const target = absolute(sourceDir, tool);
  console.log(`$ ${command} ${tool} ${args.join(" ")}`);
  const result = spawnSync(command, [target, ...args], { cwd: sourceDir, stdio });
  if (result.error) throw result.error;
  if (explainFailure && result.status !== 0) {
    // The probe's output is captured, so say why it declined instead of rebuilding silently.
    const reason = String(result.stderr || "").trim().split("\n").slice(0, 5).join("\n");
    if (reason) console.log(`receipt-only probe declined: ${reason}`);
  }
  return result.status ?? 1;
}

function runOrExit(sourceDir, tool, args = []) {
  const status = run(sourceDir, tool, args);
  if (status !== 0) process.exit(status);
}

/** Probe only retained receipts; a cold check must not compute before the build. */
export function familyCheckCurrent(sourceDir, generator) {
  return run(sourceDir, generator, ["--check", "--receipt-only"], { stdio: ["ignore", "pipe", "pipe"], explainFailure: true }) === 0;
}

/**
 * Skip is opt-in. Only families whose --check --receipt-only proves current inputs and outputs
 * (today: shared procurement's bounded receipt probe) may set skip_when_check_current.
 * Receipt-schema / idle-ok generators must rebuild every boundary pass.
 */
export function familyMaySkipWhenCheckCurrent(family) {
  return family?.skip_when_check_current === true;
}

/** Decide whether this family may skip a rebuild on this source tree. */
export function decideFamilyRebuildAction(family, sourceDir) {
  if (!familyMaySkipWhenCheckCurrent(family)) return "build";
  return familyCheckCurrent(sourceDir, family.generator) ? "skip" : "build";
}

function stableEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Collect SHA-256 hashes of the generator file and all transitive relative local
 * ESM imports inside sourceDir so any helper-code change invalidates the cache.
 */
export function collectGeneratorCodeHashes(sourceDir, generatorRelPath, fileHashFn = fileHash) {
  const rootAbs = resolve(sourceDir);
  const visited = new Map();
  const queue = [generatorRelPath];
  while (queue.length) {
    const rel = queue.shift().replaceAll("\\", "/");
    if (visited.has(rel)) continue;
    const abs = resolve(rootAbs, rel);
    const localRel = relative(rootAbs, abs);
    if (!localRel || localRel.startsWith("..") || isAbsolute(localRel)) continue;
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const normalized = localRel.replaceAll("\\", "/");
    if (visited.has(normalized)) continue;
    visited.set(normalized, fileHashFn(sourceDir, normalized));
    if (/\.(?:m?js|cjs)$/i.test(normalized)) {
      const code = readFileSync(abs, "utf8");
      for (const match of code.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[\w*\s{},$]*?\s+from\s+)?["'](\.[^"']+)["']/g)) {
        const targetAbs = resolve(dirname(abs), match[1]);
        const targetRel = relative(rootAbs, targetAbs);
        if (targetRel && !targetRel.startsWith("..") && !isAbsolute(targetRel)) {
          queue.push(targetRel);
        }
      }
    }
  }
  return Object.fromEntries([...visited.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function loadIncrementalCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) {
    return { schema: INCREMENTAL_CACHE_SCHEMA, families: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (parsed?.schema === INCREMENTAL_CACHE_SCHEMA && parsed.families && typeof parsed.families === "object") {
      return parsed;
    }
  } catch {
    // Corrupt or unreadable cache falls back to full cold build.
  }
  return { schema: INCREMENTAL_CACHE_SCHEMA, families: {} };
}

export function saveIncrementalCache(cachePath, cache) {
  if (!cachePath) return;
  const resolved = resolve(cachePath);
  mkdirSync(dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  renameSync(tmp, resolved);
}

function safeOutputHashes(sourceDir, paths, outputHashesFn) {
  try {
    return outputHashesFn(sourceDir, paths);
  } catch {
    return null;
  }
}

export function resolveIncrementalCachePath(explicitPath = null, env = process.env) {
  if (explicitPath) return explicitPath;
  const configured = env.CITYSCROLL_DERIVED_JSON_CACHE;
  if (configured === "off" || configured === "false" || configured === "0") return null;
  if (configured) return configured;
  return null;
}

function retiredR2PathPrefixes(sourceDir) {
  const registryPath = absolute(sourceDir, "ops/first-class-refresh/r2-data-plane-datasets.json");
  if (!existsSync(registryPath)) return [];
  try {
    const reg = readJson(registryPath);
    return (reg.datasets || [])
      .filter((d) => d?.git_commit === false)
      .flatMap((d) => d.paths || [])
      .map((p) => String(p).replace(/\/+$/, ""));
  } catch {
    return [];
  }
}

function isPathCoveredByPrefixes(relPath, prefixes) {
  const clean = String(relPath || "").replace(/\/+$/, "");
  return prefixes.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`));
}

export function isFamilyRetiredToR2(sourceDir, family) {
  const prefixes = retiredR2PathPrefixes(sourceDir);
  if (!prefixes.length) return false;
  const outputs = family.output_paths || [];
  if (!outputs.length || !outputs.every((p) => isPathCoveredByPrefixes(p, prefixes))) return false;
  const anyOutputMissing = outputs.some((p) => !existsSync(absolute(sourceDir, p)));
  const anyRetiredSourceMissing = (family.source_paths || [])
    .some((p) => isPathCoveredByPrefixes(p, prefixes) && !existsSync(absolute(sourceDir, p)));
  return anyOutputMissing || anyRetiredSourceMissing;
}

/**
 * Run generated families in order. Exported so tests can drive both the receipt
 * skip path and content-addressed incremental caching without the warehouse
 * source-snapshot gate.
 */
export function outputHeldByPins(outputPath, pinnedPaths) {
  const path = String(outputPath || "");
  if (!path || !pinnedPaths) return false;
  if (typeof pinnedPaths.has === "function" && pinnedPaths.has(path)) return true;
  for (const pinned of pinnedPaths) {
    const prefix = String(pinned).endsWith("/") ? String(pinned) : `${pinned}/`;
    const outputPrefix = path.endsWith("/") ? path : `${path}/`;
    if (path.startsWith(prefix) || String(pinned).startsWith(outputPrefix)) return true;
  }
  return false;
}

export function familyHeldByPins(family, pinnedPaths) {
  if (!pinnedPaths) return false;
  const outputs = family?.output_paths || [];
  for (let index = 0; index < outputs.length; index += 1) {
    if (outputHeldByPins(outputs[index], pinnedPaths)) return true;
  }
  return false;
}

export function runGeneratedFamilies(
  sourceDir,
  families,
  { fileHashFn = fileHash, outputHashesFn = outputHashes, incrementalCachePath = null } = {},
) {
  const cache = incrementalCachePath ? loadIncrementalCache(incrementalCachePath) : null;
  const results = [];
  const retiredPrefixes = retiredR2PathPrefixes(sourceDir);
  const hashPresentOutputs = (dir, paths) => outputHashesFn(dir, paths.filter(
    (path) => !isPathCoveredByPrefixes(path, retiredPrefixes) || existsSync(absolute(dir, path)),
  ));
  for (const family of families) {
    const familyStartedAt = performance.now();
    if (isFamilyRetiredToR2(sourceDir, family)) {
      console.log(`skip ${family.id}: outputs retired to R2 data plane (git_commit=false)`);
      results.push({
        id: family.id,
        generator: family.generator,
        duration_ms: Math.round(performance.now() - familyStartedAt),
        skipped: true,
        skip_reason: "retired_to_r2",
        source_hashes: {},
        outputs: [],
      });
      continue;
    }
    const sourceHashes = Object.fromEntries(
      familySourcePaths(sourceDir, family)
        .sort()
        .map((filePath) => [
          filePath,
          (!existsSync(absolute(sourceDir, filePath)) && isPathCoveredByPrefixes(filePath, retiredPrefixes))
            ? "retired_to_r2"
            : fileHashFn(sourceDir, filePath),
        ]),
    );
    const codeHashes = cache ? collectGeneratorCodeHashes(sourceDir, family.generator, fileHashFn) : null;

    if (cache) {
      const cached = cache.families?.[family.id];
      const currentOutputs = cached ? safeOutputHashes(sourceDir, family.output_paths, hashPresentOutputs) : null;
      if (
        cached
        && currentOutputs != null
        && stableEqual(cached.code_hashes, codeHashes)
        && stableEqual(cached.source_hashes, sourceHashes)
        && stableEqual(cached.outputs, currentOutputs)
      ) {
        console.log(`skip ${family.id}: content-addressed input, code, and output hashes unchanged`);
        results.push({
          id: family.id,
          generator: family.generator,
          duration_ms: Math.round(performance.now() - familyStartedAt),
          skipped: true,
          skip_reason: "content_hash_match",
          source_hashes: sourceHashes,
          outputs: currentOutputs,
        });
        continue;
      }
    }

    const action = decideFamilyRebuildAction(family, sourceDir);
    if (action === "skip") {
      console.log(`skip ${family.id}: skip_when_check_current and receipt-only probe already current`);
      const outputs = hashPresentOutputs(sourceDir, family.output_paths);
      if (cache) {
        cache.families[family.id] = {
          code_hashes: codeHashes,
          source_hashes: sourceHashes,
          outputs,
          updated_at: new Date().toISOString(),
        };
      }
      results.push({
        id: family.id,
        generator: family.generator,
        duration_ms: Math.round(performance.now() - familyStartedAt),
        skipped: true,
        skip_reason: "check_current",
        source_hashes: sourceHashes,
        outputs,
      });
      continue;
    }
    runOrExit(sourceDir, family.generator);
    runOrExit(sourceDir, family.generator, ["--check"]);
    const outputs = hashPresentOutputs(sourceDir, family.output_paths);
    if (cache) {
      cache.families[family.id] = {
        code_hashes: codeHashes,
        source_hashes: sourceHashes,
        outputs,
        updated_at: new Date().toISOString(),
      };
    }
    results.push({
      id: family.id,
      generator: family.generator,
      duration_ms: Math.round(performance.now() - familyStartedAt),
      skipped: false,
      source_hashes: sourceHashes,
      outputs,
    });
  }
  if (cache) saveIncrementalCache(incrementalCachePath, cache);
  return results;
}

// Keeps runGeneratedFamilies unchanged so the cold-build loop stays on its
// existing compute exception. Held families never enter that loop.
export function runFamiliesHoldingPins(sourceDir, families, options = {}) {
  const pinned = options.holdPinnedPaths;
  if (!pinned) return runGeneratedFamilies(sourceDir, families, options);
  const open = [];
  const held = [];
  const list = families || [];
  for (let index = 0; index < list.length; index += 1) {
    const family = list[index];
    if (!familyHeldByPins(family, pinned)) {
      open.push(family);
      continue;
    }
    console.log(`skip ${family.id}: pinned release output held at release bytes`);
    held.push({
      id: family.id,
      generator: family.generator,
      duration_ms: 0,
      skipped: true,
      skip_reason: "pinned_release_held",
      source_hashes: {},
      outputs: [],
    });
  }
  const ran = runGeneratedFamilies(sourceDir, open, options);
  const results = [];
  let cursor = 0;
  for (let index = 0; index < list.length; index += 1) {
    if (familyHeldByPins(list[index], pinned)) {
      const row = held[0];
      held.shift();
      results.push(row);
    } else {
      results.push(ran[cursor]);
      cursor += 1;
    }
  }
  return results;
}

function validateManifest(sourceDir, manifest) {
  if (manifest.schema !== "cityscroll.derived_json_build_manifest.v1") throw new Error("invalid derived JSON build manifest schema");
  if (manifest.delivery?.public_tree !== "site/data") throw new Error("derived JSON build boundary must publish site/data");
  if (manifest.delivery?.request_time_source_reads !== false) throw new Error("derived JSON build boundary permits request-time source reads");
  if (!Array.isArray(manifest.generated_families) || !manifest.generated_families.length) throw new Error("derived JSON build manifest has no generated families");
  const ids = new Set();
  const earlierOutputs = new Set();
  const retiredPrefixes = retiredR2PathPrefixes(sourceDir);
  for (const family of manifest.generated_families) {
    if (!family.id || ids.has(family.id)) throw new Error(`duplicate or missing generated family id: ${family.id}`);
    ids.add(family.id);
    if (!family.generator || !family.source_paths?.length || !family.output_paths?.length) throw new Error(`incomplete generated family: ${family.id}`);
    if (family.skip_when_check_current != null && typeof family.skip_when_check_current !== "boolean") {
      throw new Error(`skip_when_check_current must be boolean for ${family.id}`);
    }
    assertFile(sourceDir, family.generator, `generator for ${family.id}`);
    for (const path of familySourcePaths(sourceDir, family)) {
      if (!existsSync(absolute(sourceDir, path)) && isPathCoveredByPrefixes(path, retiredPrefixes)) continue;
      if (!existsSync(absolute(sourceDir, path)) && isPathCoveredByPrefixes(path, [...earlierOutputs])) continue;
      assertFile(sourceDir, path, `source for ${family.id}`);
    }
    for (const outPath of family.output_paths) {
      earlierOutputs.add(String(outPath).replace(/\/+$/, ""));
    }
  }
}

function main() {
  const startedAt = performance.now();
  const args = parseArgs(process.argv.slice(2));
  const sourceDir = resolve(args.sourceDir);
  const manifestPath = absolute(sourceDir, "warehouse/derived_json_build_manifest.json");
  const manifest = readJson(manifestPath);
  validateManifest(sourceDir, manifest);
  const sourceSnapshot = assertSourceSnapshot(sourceDir, manifest);
  if (args.validateOnly) {
    console.log(`Derived JSON build boundary valid (snapshot ${sourceSnapshot.sha256})`);
    return;
  }
  const incrementalCachePath = resolveIncrementalCachePath(args.incrementalCache);
  // Opt-in skip only for families whose --check --receipt-only proves current
  // inputs and outputs, or whose content-addressed incremental cache proves
  // identical input, generator code graph, and on-disk output hashes.
  // The hosted Git-only rebuild sets HOLD_PINNED_OUTPUTS so families that emit
  // a pinned output keep the hydrated release bytes for the whole run.
  const holdPinnedPaths = process.env[HOLD_PINNED_OUTPUTS] === "1" ? pinnedReleasePaths(sourceDir) : null;
  const families = runFamiliesHoldingPins(sourceDir, manifest.generated_families, {
    incrementalCachePath,
    holdPinnedPaths,
  });

  const elapsedMs = performance.now() - startedAt;
  // This boundary runs only when generated artifacts are rebuilt. Its elapsed time
  // therefore measures the cold build; cached artifact jobs do not invoke it.
  const budget = manifest.ci_time_budget;
  if (budget?.mode !== "cold-build") throw new Error("derived JSON CI time budget must be explicitly marked cold-build");
  const budgetSeconds = Number(budget.seconds);
  if (!Number.isFinite(budgetSeconds) || budgetSeconds <= 0) throw new Error("derived JSON cold-build CI time budget is missing or invalid");
  if (elapsedMs > budgetSeconds * 1000) {
    throw new Error(`derived JSON cold build boundary exceeded CI time budget: ${(elapsedMs / 1000).toFixed(2)}s > ${budgetSeconds}s`);
  }
  const receiptPath = resolve(args.receipt || join(sourceDir, ".artifacts/derived-json-build-receipt.json"));
  mkdirSync(resolve(receiptPath, ".."), { recursive: true });
  const receipt = {
    schema: SCHEMA,
    source_snapshot: sourceSnapshot,
    public_delivery: "site/data",
    ci_time_budget_mode: budget.mode,
    ci_time_budget_seconds: budgetSeconds,
    elapsed_ms: Math.round(elapsedMs),
    families,
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  if (args.timingReceipt) {
    const timingReceiptPath = absolute(sourceDir, args.timingReceipt);
    mkdirSync(resolve(timingReceiptPath, ".."), { recursive: true });
    writeFileSync(timingReceiptPath, `${JSON.stringify({
      schema: "cityscroll.derived_json_build_timing.v1",
      result: "pass",
      elapsed_ms: Math.round(elapsedMs),
      families: families.map(({ id, generator, duration_ms }) => ({ id, generator, duration_ms })),
    }, null, 2)}\n`);
  }
  console.log(`Derived JSON build boundary complete (${families.length} families)`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
