/**
 * A store binding that also answers for published files from a checkout's copy.
 *
 * The Worker takes a store's silence about a published file as a failure, so a local store that holds only part of
 * what is published names the rest here. Only reads are wrapped; nothing is written to the store beneath.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { CHANNEL_SCHEMA, channelKeyFor } from "../../worker/src/lib/data_plane_manifest.mjs";

const KEY_PREFIX = "checkout-served/";

function stored(bytes) {
  return {
    body: bytes,
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
    async text() { return bytes.toString("utf8"); },
    async json() { return JSON.parse(bytes.toString("utf8")); },
  };
}

/**
 * @param bucket the store binding (`get`) to read first
 * @param channel the channel whose list of files gains the checkout's copies
 * @param root the checkout; a served path `data/x.json` is read from `site/data/x.json`
 * @param servedPaths `[servedPath, datasetId]` pairs; a path the checkout lacks, or the store already lists, is left alone
 */
export function withCheckoutServedFiles(bucket, channel, root, servedPaths) {
  const fileFor = (servedPath) => path.join(root, "site", servedPath);
  const datasetOf = new Map(servedPaths);
  const routeFor = (servedPath) => {
    const bytes = readFileSync(fileFor(servedPath));
    return {
      dataset_id: datasetOf.get(servedPath), release_id: "checkout", object_key: `${KEY_PREFIX}${servedPath}`,
      sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength, content_type: "application/json",
    };
  };
  return {
    ...bucket,
    async get(key) {
      if (key.startsWith(KEY_PREFIX)) {
        const servedPath = key.slice(KEY_PREFIX.length);
        return datasetOf.has(servedPath) && existsSync(fileFor(servedPath)) ? stored(readFileSync(fileFor(servedPath))) : null;
      }
      const held = await bucket.get(key);
      if (key !== channelKeyFor(channel)) return held;
      const manifest = held ? await held.json() : { schema: CHANNEL_SCHEMA, channel, routes: {} };
      const added = servedPaths
        .filter(([servedPath]) => !manifest.routes[servedPath] && existsSync(fileFor(servedPath)))
        .map(([servedPath]) => [servedPath, routeFor(servedPath)]);
      return stored(Buffer.from(JSON.stringify({ ...manifest, routes: { ...manifest.routes, ...Object.fromEntries(added) } })));
    },
  };
}
