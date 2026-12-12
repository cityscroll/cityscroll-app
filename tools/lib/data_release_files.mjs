/**
 * File-level helpers shared by the single-dataset publisher and the release
 * group stager: bounded concurrency, hashing, and expansion of registry paths
 * into content-addressed release entries.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import {
  contentMetadataForPath,
  normalizeServedDataPath,
  objectKeyForHash,
} from "../../worker/src/lib/data_plane_manifest.mjs";

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export async function runWithConcurrency(items, concurrency, workerFn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  const limit = Math.min(Math.max(1, concurrency), items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  }));
  return results;
}

/**
 * Expand file or directory paths relative to rootDir into sorted release file
 * descriptors. The production route allowlist validates each served path.
 */
export function expandDatasetFiles(rootDir, rawPaths) {
  const expanded = [];
  const visit = (absPath) => {
    const stat = statSync(absPath);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        visit(path.join(absPath, entry.name));
      }
      return;
    }
    if (!stat.isFile()) return;
    const rel = path.relative(rootDir, absPath).replaceAll("\\", "/");
    const stripped = rel.startsWith("site/") ? rel.slice("site/".length) : rel;
    const servedPath = normalizeServedDataPath(stripped);
    if (!servedPath) {
      throw new Error(`dataset path must map to a supported data-plane route: ${rel}`);
    }
    expanded.push({ diskPath: absPath, servedPath });
  };
  for (const input of rawPaths) {
    const abs = path.isAbsolute(input) ? input : path.resolve(rootDir, input);
    if (!existsSync(abs)) throw new Error(`dataset input path does not exist: ${input}`);
    visit(abs);
  }
  return expanded.sort((a, b) => a.servedPath.localeCompare(b.servedPath));
}

/** Read and hash expanded files into release file entries (bytes kept for upload). */
export function hashDatasetFiles(expanded) {
  return expanded.map(({ diskPath, servedPath }) => {
    const bytes = readFileSync(diskPath);
    const sha256 = sha256Hex(bytes);
    const objectKey = objectKeyForHash(sha256);
    const meta = contentMetadataForPath(servedPath);
    return {
      servedPath,
      bytes,
      sha256,
      objectKey,
      meta,
      entry: {
        served_path: servedPath,
        object_key: objectKey,
        sha256,
        bytes: bytes.byteLength,
        content_type: meta.content_type,
        ...(meta.content_encoding ? { content_encoding: meta.content_encoding } : {}),
      },
    };
  });
}
