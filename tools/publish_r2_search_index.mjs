#!/usr/bin/env node
// Builds the compact Pilot D + C R2 search bundle from
// `worker/src/data/keyword_search_index_shards/*.json.gz`:
//   - meta.json        (~5 KB): family metadata + doc_count + checksums
//   - index.bin        (~2.3 MB): cityscroll-search-index-wasm delta-varint postings
//   - docs.index.bin   (~281 KB): CSRG v1 fixed-width (u64 offset, u32 length) table
//   - docs.records.bin (~75 MB): concatenated UTF-8 JSON documents for R2 Range reads
//
// Matches D1 `keyword_search_fts` exact search_text extraction:
//   [document.title, document.summary, document.search_text].filter(Boolean).join(" ")

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { loadDefaultSearchIndexWasm } from "../worker/src/lib/search_index_wasm.mjs";

const RANGE_MAGIC = Buffer.from("CSRG", "ascii");
const RANGE_VERSION = 1;
const RANGE_HEADER_BYTES = 16;
const RANGE_ENTRY_BYTES = 12;

export function encodeDocsRangeArchive(documents) {
  const count = documents.length;
  const indexBuf = Buffer.alloc(RANGE_HEADER_BYTES + count * RANGE_ENTRY_BYTES);
  RANGE_MAGIC.copy(indexBuf, 0);
  indexBuf.writeUInt32LE(RANGE_VERSION, 4);
  indexBuf.writeUInt32LE(count, 8);
  indexBuf.writeUInt32LE(0, 12);

  const chunks = new Array(count);
  let offset = 0n;
  for (let i = 0; i < count; i += 1) {
    const encoded = Buffer.from(JSON.stringify(documents[i]), "utf8");
    const pos = RANGE_HEADER_BYTES + i * RANGE_ENTRY_BYTES;
    indexBuf.writeBigUInt64LE(offset, pos);
    indexBuf.writeUInt32LE(encoded.byteLength, pos + 8);
    chunks[i] = encoded;
    offset += BigInt(encoded.byteLength);
  }
  return {
    indexBytes: new Uint8Array(indexBuf.buffer, indexBuf.byteOffset, indexBuf.byteLength),
    dataBytes: Buffer.concat(chunks),
    count,
  };
}

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export async function buildR2SearchBundle({
  shardDir = path.resolve("worker/src/data/keyword_search_index_shards"),
  outDir,
} = {}) {
  if (!outDir) throw new Error("buildR2SearchBundle requires outDir");
  fs.mkdirSync(outDir, { recursive: true });

  const files = fs.readdirSync(shardDir).filter((f) => f.endsWith(".json.gz")).sort();
  const families = {};
  const indexDocs = [];
  const rawDocs = [];
  let nextFamilyIdx = 0;

  for (const file of files) {
    const full = path.join(shardDir, file);
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(full)).toString("utf8"));
    const familyId = String(parsed.family || file.replace(/\.json\.gz$/, ""));
    const familyIdx = nextFamilyIdx++;
    const docs = Array.isArray(parsed.documents) ? parsed.documents : [];
    families[familyId] = {
      family_idx: familyIdx,
      source: parsed.source ?? null,
      as_of: parsed.as_of ?? null,
      source_row_count: Number(parsed.source_row_count) || 0,
      indexed_count: Number(parsed.indexed_count) || docs.length,
      coverage: Array.isArray(parsed.coverage) ? parsed.coverage : [],
    };
    for (const doc of docs) {
      const searchText = [doc.title, doc.summary, doc.search_text].filter(Boolean).join(" ");
      indexDocs.push({ family: familyIdx, text: searchText });
      rawDocs.push(doc);
    }
  }

  const adapter = await loadDefaultSearchIndexWasm();
  const indexBin = adapter.buildIndexBin(indexDocs);
  const { indexBytes: docsIndexBin, dataBytes: docsRecordsBin } = encodeDocsRangeArchive(rawDocs);

  const indexPath = path.join(outDir, "index.bin");
  const docsIndexPath = path.join(outDir, "docs.index.bin");
  const docsRecordsPath = path.join(outDir, "docs.records.bin");
  const metaPath = path.join(outDir, "meta.json");

  fs.writeFileSync(indexPath, indexBin);
  fs.writeFileSync(docsIndexPath, docsIndexBin);
  fs.writeFileSync(docsRecordsPath, docsRecordsBin);

  const meta = {
    schema: "cityscroll.search_index_bundle.v1",
    generated_at: new Date().toISOString(),
    doc_count: rawDocs.length,
    family_count: Object.keys(families).length,
    families,
    artifacts: {
      "index.bin": { bytes: indexBin.byteLength, sha256: sha256Hex(indexBin) },
      "docs.index.bin": { bytes: docsIndexBin.byteLength, sha256: sha256Hex(docsIndexBin) },
      "docs.records.bin": { bytes: docsRecordsBin.byteLength, sha256: sha256Hex(docsRecordsBin) },
    },
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  return { outDir, meta };
}

export function uploadR2SearchBundle({
  outDir,
  bucket = "cityscroll-data",
  prefix = "search/v1",
  wranglerBin = "wrangler",
} = {}) {
  const cleanPrefix = String(prefix).replace(/^\/+|\/+$/g, "");
  const files = [
    ["docs.records.bin", "application/octet-stream"],
    ["docs.index.bin", "application/octet-stream"],
    ["index.bin", "application/octet-stream"],
    ["meta.json", "application/json"],
  ];
  for (const [name, contentType] of files) {
    const filePath = path.join(outDir, name);
    execFileSync(wranglerBin, [
      "r2", "object", "put", `${bucket}/${cleanPrefix}/${name}`,
      "--file", filePath,
      "--content-type", contentType,
      "--remote",
    ], { stdio: "inherit" });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let shardDir = path.resolve("worker/src/data/keyword_search_index_shards");
  let outDir = path.resolve(".cache/r2-search-bundle");
  let bucket = "cityscroll-data";
  let prefix = "search/v1";
  let upload = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--shard-dir" && args[i + 1]) shardDir = path.resolve(args[++i]);
    else if (args[i] === "--out-dir" && args[i + 1]) outDir = path.resolve(args[++i]);
    else if (args[i] === "--bucket" && args[i + 1]) bucket = args[++i];
    else if (args[i] === "--prefix" && args[i + 1]) prefix = args[++i];
    else if (args[i] === "--upload") upload = true;
  }
  const { meta } = await buildR2SearchBundle({ shardDir, outDir });
  if (upload) uploadR2SearchBundle({ outDir, bucket, prefix });
  console.log(JSON.stringify({
    schema: meta.schema,
    doc_count: meta.doc_count,
    family_count: meta.family_count,
    artifacts: meta.artifacts,
    uploaded: upload ? `${bucket}/${prefix}` : null,
  }, null, 2));
}
