/**
 * Pinned replay of one published bid-document shard.
 *
 * Notice 38911 was published with a contract length of "5 Consecutive Calendar
 * Days" beside an excerpt that reads 1095. Its rows had been read under older
 * fact rules, and after the notice left the open list nothing read them again.
 * The inputs are the shard exactly as it was served and the page text the
 * document reader returns for its seven files. `pin.json` records their hashes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import { readProcurementDocumentPublication } from "../tools/publish_procurement_documents.mjs";
import { refreshOpenProcurementDocuments } from "../tools/refresh_open_procurement_documents.mjs";
import { runWithDocumentReader } from "../warehouse/lib/document_reader.mjs";
import { NAVIGATOR_DOCUMENT_FACTS_VERSION } from "../warehouse/lib/navigator_rfx_document_facts.mjs";
import { NAVIGATOR_DOCUMENT_SCHEMA, NAVIGATOR_MANIFEST_SCHEMA } from "../warehouse/lib/navigator_rfx_documents.mjs";
import * as standInReader from "./helpers/document_reader_stand_in.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "procurement_document_reread");
const pin = JSON.parse(readFileSync(path.join(FIXTURE, "pin.json"), "utf8"));
const shardBytes = readFileSync(path.join(FIXTURE, pin.shard.file));
const cachedReadBytes = readFileSync(path.join(FIXTURE, pin.cached_reads.file));
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

const CONTRACT_BOOK = "255647851";
const contractLength = (rows) => rows.find((row) => String(row.document_id) === CONTRACT_BOOK)
  .facts.find((fact) => fact.id === "period-of-performance");

/** The pinned shard as a publication of its own, with the cached reads in the staging directory. */
function pinnedPublication(root) {
  const siteDataDir = path.join(root, "site-data");
  const stagingDir = path.join(root, "staging");
  mkdirSync(path.join(siteDataDir, "procurement_documents"), { recursive: true });
  writeFileSync(path.join(siteDataDir, pin.shard.path), shardBytes);
  writeFileSync(path.join(siteDataDir, "procurement_documents.json"), JSON.stringify({
    schema: NAVIGATOR_MANIFEST_SCHEMA,
    version: 1,
    generated_at: "2026-12-24T19:22:18.399Z",
    representation: "sharded",
    shard_schema: NAVIGATOR_DOCUMENT_SCHEMA,
    ontology_version: "procurement-documents.v1",
    shards: [{ path: pin.shard.path, bytes: pin.shard.bytes, sha256: pin.shard.sha256, row_count: pin.documents.length, rfp_id: "38911" }],
    subjects: {},
    subject_digests: {},
  }));
  for (const [file, read] of Object.entries(JSON.parse(gunzipSync(cachedReadBytes).toString("utf8")))) {
    const target = path.join(stagingDir, ...file.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(read));
  }
  const listingsPath = path.join(root, "listings.json");
  // The notice has left the open list, so no run observes it.
  writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
  const rows = () => readProcurementDocumentPublication(siteDataDir).shards[0].shard.rows;
  const refresh = () => runWithDocumentReader(standInReader, () => standInReader.withStandIn({
    textLayer: "pdftotext 26.12.0",
    ocr: null,
    read: async () => { throw new Error("the pinned replay reads no file"); },
  }, () => refreshOpenProcurementDocuments({
    listingsPath,
    siteDataDir,
    stagingDir,
    projectRoot: path.join(root, "project"),
    summaryOut: path.join(root, "summary.json"),
    pauseMs: 0,
    httpGet: async (url) => { throw new Error(`the pinned replay downloads nothing: ${url}`); },
  })));
  return { rows, refresh };
}

test("the pinned inputs are the files the pin names", () => {
  assert.deepEqual([shardBytes.length, sha256Hex(shardBytes)], [pin.shard.bytes, pin.shard.sha256]);
  assert.deepEqual([cachedReadBytes.length, sha256Hex(cachedReadBytes)], [pin.cached_reads.bytes, pin.cached_reads.sha256]);
  assert.equal(sha256Hex(gunzipSync(cachedReadBytes)), pin.cached_reads.json_sha256);
  const shard = JSON.parse(shardBytes.toString("utf8"));
  assert.deepEqual(
    shard.rows.map((row) => [String(row.document_id), row.sha256]),
    pin.documents.map((document) => [document.document_id, document.sha256]),
  );
  // As published: every row under rules v4, and a contract length that contradicts its own excerpt.
  assert.deepEqual([...new Set(shard.rows.map((row) => row.extraction_key.rules_version))], ["navigator_rfx_document_facts.v4"]);
  const published = contractLength(shard.rows);
  assert.equal(published.value, "5 Consecutive Calendar Days");
  assert.match(published.excerpt, /_+1095_+ Consecutive Calendar Days/);
});

test("the pinned shard is read again under the current rules from cached page text, and its contract length reads 1095", async () => {
  await withTempDir("procurement-reread-pinned-", async (root) => {
    const { rows, refresh } = pinnedPublication(root);
    const published = rows();

    const summary = await refresh();
    const reread = rows();
    const length = contractLength(reread);
    assert.deepEqual([length.value, length.pdf_page], ["1095 Consecutive Calendar Days", 37]);
    assert.match(length.excerpt, /_+1095_+ Consecutive Calendar Days/);
    assert.deepEqual(reread.map((row) => row.extraction_key.rules_version), reread.map(() => NAVIGATOR_DOCUMENT_FACTS_VERSION));
    assert.deepEqual(
      [summary.targets_selected, summary.rows_reread_from_cache, summary.rows_reread_from_fetch, summary.rows_left_unread],
      [0, pin.documents.length, 0, 0],
    );

    // The same files, acquired when they were: only the reading changes.
    const identity = (row) => [row.document_id, row.label, row.official_url, row.sha256, row.bytes, row.acquired_at, row.capture_receipt, row.page_count];
    assert.deepEqual(reread.map(identity), published.map(identity));
    // Scanned pages the cached read left unread stay listed as unread.
    assert.deepEqual(reread.map((row) => row.ocr_required_pages.length), published.map((row) => row.ocr_required_pages.length));

    const again = await refresh();
    assert.deepEqual([again.rows_reread_from_cache, again.rows_reread_from_fetch, again.updated_shards], [0, 0, 0]);
  });
});
