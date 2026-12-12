#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  ADDRESS_INDEX_MANIFEST_SCHEMA,
  createPrecomputedAddressGeocoder,
} from "../../site/precomputed_address_geocoder.mjs";
import { PAD_INDEX_REVISION } from "../../tools/lib/geocoder_address_index.mjs";

const baseUrl = "https://cityscroll.org";
const indexPath = "/data/address-index/";
const manifestPath = `${indexPath}manifest.json`;
const cases = [
  { address: "55 Water Street, New York, NY 10041", before: "1000321001", corrected: "1000327501" },
  { address: "1 Liberty Plaza, Manhattan, NY 10006", before: "1000621001", corrected: "1000627501" },
  { address: "375 Pearl Street, Manhattan, NY 10038", before: "1001131001", corrected: "1001137501" },
  { address: "9 Centre Street, Manhattan, NY 10007", before: "1001210001", corrected: "1001210001" },
  { address: "1 Broadway" },
];

async function verifyCondoBilling({ mode, directory }) {
  const local = mode === "candidate";
  const before = mode === "baseline";
  const read = async (pathname, expectedRelease) => {
    const filename = pathname.slice(indexPath.length);
    assert.match(pathname, /^\/data\/address-index\/(?:manifest|[a-f0-9]{2})\.json$/);
    if (local) return { bytes: await readFile(resolve(directory, filename)), release: null };

    const response = await fetch(new URL(pathname, baseUrl), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "cache-control": "no-cache" },
    });
    assert.ok(response.ok, `${pathname}: HTTP ${response.status}`);
    assert.equal(response.headers.get("x-cityscroll-data-plane"), "r2", `${pathname}: expected R2`);
    const release = response.headers.get("x-cityscroll-data-release");
    assert.match(release || "", /^address-index@[^\s]+$/, `${pathname}: missing release`);
    if (expectedRelease) assert.equal(release, expectedRelease, `${pathname}: release changed`);
    return { bytes: Buffer.from(await response.arrayBuffer()), release };
  };

  const { bytes: manifestBytes, release } = await read(manifestPath);
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.schema, ADDRESS_INDEX_MANIFEST_SCHEMA);
  assert.equal(manifest.source?.index_revision, before ? undefined : PAD_INDEX_REVISION,
    `PAD index revision mismatch for ${release ?? "candidate"} (found ${manifest.source?.index_revision ?? "none"})`);
  assert.equal(manifest.shard_count, Object.keys(manifest.shards).length);
  if (before) assert.equal(manifest.source.version, "26c");
  else assert.ok(manifest.coverage.condo_billing_remapped_address_rows > 0);

  const checkedShards = [];
  let shardFailure;
  const geocode = createPrecomputedAddressGeocoder({
    fetchImpl: async (pathname) => {
      if (pathname === manifestPath) return new Response(manifestBytes);
      try {
        const key = pathname.slice(indexPath.length, -5);
        const descriptor = manifest.shards[key];
        const { bytes } = await read(pathname, release);
        assert.equal(bytes.length, descriptor.bytes, `${pathname}: manifest length mismatch`);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), descriptor.sha256,
          `${pathname}: manifest digest mismatch`);
        checkedShards.push(key);
        return new Response(bytes);
      } catch (error) {
        shardFailure = error;
        throw error;
      }
    },
  });

  const results = [];
  for (const { address, before: oldBbl, corrected } of cases) {
    const result = await geocode(address);
    if (shardFailure) throw shardFailure;
    if (corrected) {
      assert.equal(result.status, "matched", address);
      assert.equal(result.bbl, before ? oldBbl : corrected, address);
    } else {
      assert.deepEqual(result, { status: "unknown", reason: "ambiguous", candidate_count: 2 }, address);
    }
    results.push({ address, ...result });
  }

  return {
    mode,
    observed_at: new Date().toISOString(),
    manifest_url: local ? null : new URL(manifestPath, baseUrl).href,
    release,
    source: manifest.source,
    materialized_ranges: manifest.coverage.materialized_ranges,
    remapped_address_rows: manifest.coverage.condo_billing_remapped_address_rows ?? null,
    total_shards: manifest.shard_count,
    checked_shards: checkedShards,
    results,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, directory, ...extra] = process.argv.slice(2);
  if (extra.length || (mode === "candidate" ? !directory : directory || !["baseline", "production"].includes(mode))) {
    console.error("Usage: verify-condo-billing.mjs baseline | candidate <address-index directory> | production");
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await verifyCondoBilling({ mode, directory }), null, 2));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
