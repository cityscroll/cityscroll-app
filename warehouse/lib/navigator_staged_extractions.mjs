/**
 * The staging cache of document readings, read one file hash at a time.
 *
 * The cache keeps the page text of every bid document ever read, under every
 * rules version that read it, so it only grows. Loading it whole ran the
 * refresh out of memory. Here only file names are listed up front, and only the
 * last file asked for stays in memory.
 *
 * It answers `get` and `set` as the observation state's Map does, and `forSha`
 * for every reading of one file.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { readCacheFile, writeCacheFile } from "./json_cache_file.mjs";
import { isProvisionalExtraction } from "./navigator_rfx_document_facts.mjs";
import { extractionKeyString, isReusableExtraction, isUsableUnfinishedExtraction } from "./navigator_rfx_documents.mjs";

const CACHE_FILE = /^([0-9a-f]{64})--[0-9a-f]{64}\.json$/;
const stableJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

function cacheFileNames(directory) {
  const names = new Map();
  for (const name of existsSync(directory) ? readdirSync(directory).sort() : []) {
    const sha256 = CACHE_FILE.exec(name)?.[1];
    if (sha256) names.set(sha256, [...(names.get(sha256) || []), name]);
  }
  return names;
}

/** Finished readings are written as they are made. Unfinished ones wait for `writeUnfinished`. */
export function openStagedExtractions({ extractionDir, unfinishedDir, onDiscard = () => {} }) {
  const names = cacheFileNames(extractionDir);
  // Readings this run made that left scanned pages unread, by key.
  const unfinishedThisRun = new Map();
  let held = { sha256: null, entries: new Map() };

  const load = (sha256) => {
    if (held.sha256 === sha256) return held.entries;
    const entries = new Map();
    for (const name of names.get(sha256) || []) {
      const extraction = readCacheFile(path.join(extractionDir, name), { onDiscard });
      if (isReusableExtraction(extraction)) entries.set(extractionKeyString(extraction.extraction_key), extraction);
    }
    held = { sha256, entries };
    return entries;
  };
  const forSha = (sha256) => [
    ...[...load(sha256)].filter(([key]) => !unfinishedThisRun.has(key)).map(([, entry]) => entry),
    ...[...unfinishedThisRun.values()].filter((entry) => entry.extraction_key.sha256 === sha256),
  ];

  return {
    extractions: {
      forSha,
      get: (key) => forSha(JSON.parse(key)[0]).find((entry) => extractionKeyString(entry.extraction_key) === key),
      set(key, extraction) {
        const { sha256 } = extraction.extraction_key;
        if (isProvisionalExtraction(extraction)) {
          unfinishedThisRun.set(key, extraction);
          return;
        }
        unfinishedThisRun.delete(key);
        const name = `${sha256}--${createHash("sha256").update(JSON.stringify(extraction.extraction_key)).digest("hex")}.json`;
        writeCacheFile(path.join(extractionDir, name), stableJson(extraction));
        load(sha256).set(key, extraction);
        names.set(sha256, [...new Set([...(names.get(sha256) || []), name])]);
      },
    },
    // The last unfinished read of a file, as an earlier run left it.
    unfinished: {
      get(sha256) {
        const file = path.join(unfinishedDir, `${sha256}.json`);
        const extraction = existsSync(file) ? readCacheFile(file, { onDiscard }) : null;
        return isUsableUnfinishedExtraction(extraction) ? extraction : undefined;
      },
    },
    writeUnfinished() {
      for (const extraction of unfinishedThisRun.values()) {
        writeCacheFile(path.join(unfinishedDir, `${extraction.extraction_key.sha256}.json`), stableJson(extraction));
      }
    },
  };
}
