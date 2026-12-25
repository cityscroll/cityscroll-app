#!/usr/bin/env node
/**
 * Pinned replay: read a published bid-document release again, offline.
 *
 * Takes a copy of a release (`procurement_documents.json` and its shards) and a
 * directory holding the release's files, each named by its SHA-256. No notice
 * is observed. Every row the refresh would read again (older fact rules, pages
 * waiting for OCR, a Word or spreadsheet row named by the PDF text library) is
 * read from those files, and then once more from the page text the first pass
 * cached, with every download refused. The two passes must publish the same
 * rows. Prints a receipt: inputs, counts before and after, what changed, and a
 * verdict. The command exits non-zero when the verdict is not a pass.
 *
 * With --ocr-runs N it then runs the refresh N more times with OCR on, each
 * from the publication the run before left and with the same cache, and
 * records how many scanned pages each run read and how many still wait.
 *
 * Needs CITYSCROLL_DOCUMENT_READER, and no network or production credentials.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { documentReaderStatus } from "../warehouse/lib/document_reader.mjs";
import { NAVIGATOR_DOCUMENT_FACTS_VERSION } from "../warehouse/lib/navigator_rfx_document_facts.mjs";
import { publishedRowRereadReason } from "../warehouse/lib/navigator_rfx_documents.mjs";
import { withTempDir } from "./lib/with_temp_dir.mjs";
import { readProcurementDocumentPublication } from "./publish_procurement_documents.mjs";
import { refreshOpenProcurementDocuments } from "./refresh_open_procurement_documents.mjs";

const USAGE = "Usage: replay_procurement_document_reread.mjs --release-dir <dir> --documents-dir <dir> "
  + "[--receipt-out <file>] [--keep-out <dir>] [--ocr-runs N] [--ocr-run-seconds N]";

function parseArgs(argv) {
  const options = { releaseDir: null, documentsDir: null, receiptOut: null, keepOut: null, ocrRuns: 0, ocrRunSeconds: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--ocr-runs" && value) options.ocrRuns = Number.parseInt(argv[++index], 10);
    else if (arg === "--release-dir" && value) options.releaseDir = path.resolve(argv[++index]);
    else if (arg === "--documents-dir" && value) options.documentsDir = path.resolve(argv[++index]);
    else if (arg === "--receipt-out" && value) options.receiptOut = path.resolve(argv[++index]);
    else if (arg === "--keep-out" && value) options.keepOut = path.resolve(argv[++index]);
    else if (arg === "--ocr-run-seconds" && value) options.ocrRunSeconds = Number.parseInt(argv[++index], 10);
    else throw new Error(`unknown or incomplete argument: ${arg}\n${USAGE}`);
  }
  if (!options.releaseDir || !options.documentsDir) throw new Error(USAGE);
  if (!Number.isInteger(options.ocrRuns) || options.ocrRuns < 0) throw new Error(`--ocr-runs must be a whole number\n${USAGE}`);
  return options;
}

const note = (line) => process.stderr.write(`${line}\n`);
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const count = (map, key) => { map[key] = (map[key] || 0) + 1; };
const sorted = (map) => Object.fromEntries(Object.entries(map).sort(([left], [right]) => left.localeCompare(right)));

/** Counts over one publication, and its readings keyed by shard and document. */
function measure(siteDataDir) {
  const publication = readProcurementDocumentPublication(siteDataDir);
  const rulesVersions = {};
  const extractors = {};
  const rereadReasons = {};
  const readings = new Map();
  let rows = 0;
  let reviewedRows = 0;
  let reviewedBelowCurrentRules = 0;
  const currentRules = NAVIGATOR_DOCUMENT_FACTS_VERSION.split(".").at(-1);
  let facts = 0;
  let events = 0;
  let ocrPending = 0;
  let ocrApplied = 0;
  let factsFromOcr = 0;
  for (const { shard } of publication.shards) {
    for (const row of shard.rows) {
      rows += 1;
      const version = String(row.extraction_key?.rules_version || "none").split(".").at(-1);
      count(rulesVersions, version);
      count(extractors, `${row.file_kind ?? "pdf"}: ${row.extraction_key?.extractor}`);
      // A shard without an observation is a reviewed reference shard; the rules do not write it.
      if (!shard.observation) {
        reviewedRows += 1;
        if (version !== currentRules) reviewedBelowCurrentRules += 1;
      } else {
        const reason = publishedRowRereadReason(row, { rulesVersion: NAVIGATOR_DOCUMENT_FACTS_VERSION });
        if (reason) count(rereadReasons, reason);
      }
      facts += row.facts?.length ?? 0;
      events += row.events?.length ?? 0;
      ocrPending += row.ocr_pending_pages?.length ?? 0;
      ocrApplied += row.ocr_applied_pages?.length ?? 0;
      factsFromOcr += [...(row.facts || []), ...(row.events || [])].filter((item) => item.text_source === "ocr").length;
      readings.set(`${shard.subject.rfp_id}:${row.document_id}`, row);
    }
  }
  return {
    counts: {
      shards: publication.shards.length,
      rows,
      rows_in_reviewed_reference_shards: reviewedRows,
      rules_versions: sorted(rulesVersions),
      rows_below_current_rules: rows - (rulesVersions[currentRules] || 0),
      rows_to_read_again: sorted(rereadReasons),
      extractors: sorted(extractors),
      facts,
      events,
      facts_and_events_from_ocr: factsFromOcr,
      ocr_applied_pages: ocrApplied,
      ocr_pending_pages: ocrPending,
    },
    readings,
    reviewedBelowCurrentRules,
  };
}

const itemValue = (item) => JSON.stringify(item.value ?? item.local ?? item.applicability ?? null);

/** Facts and events that differ between two readings of the same rows. */
function diffReadings(before, after) {
  const changes = { value_changed: [], added: [], removed: [] };
  for (const [key, row] of after) {
    const prior = before.get(key);
    if (!prior) continue;
    for (const field of ["facts", "events"]) {
      const was = new Map((prior[field] || []).map((item) => [item.id, item]));
      const now = new Map((row[field] || []).map((item) => [item.id, item]));
      for (const [id, item] of now) {
        const old = was.get(id);
        const entry = { document: key, label: row.label, id, pdf_page: item.pdf_page ?? null };
        if (!old) changes.added.push({ ...entry, value: itemValue(item) });
        else if (itemValue(old) !== itemValue(item)) changes.value_changed.push({ ...entry, before: itemValue(old), after: itemValue(item), excerpt: item.excerpt ?? null });
      }
      for (const [id, item] of was) {
        if (!now.has(id)) changes.removed.push({ document: key, label: row.label, id, pdf_page: item.pdf_page ?? null, value: itemValue(item) });
      }
    }
  }
  return changes;
}

const VOLATILE = new Set(["acquired_at", "extracted_at", "requested_at", "retrieved_at", "latency_ms", "generated_at", "cache_hit", "stored_bytes", "raw_object_path", "capture_receipt", "bytes", "content_type"]);
const stable = (value) => JSON.stringify(value, (key, item) => (VOLATILE.has(key) ? undefined : item));
const rowsWaitingForOcr = (reasons) => Object.keys(reasons || {}).every((key) => key.endsWith(":ocr_not_run"));
const rowsLeftWaitingForOcr = (summary, reason) => (summary.reread_left || [])
  .filter((item) => item.reason === reason && item.left === "ocr_not_run").length;

export async function replayProcurementDocumentReread({ releaseDir: givenReleaseDir, documentsDir, keepOut = null, ocrRuns = 0, ocrRunSeconds } = {}) {
  const manifestBytes = readFileSync(path.join(givenReleaseDir, "procurement_documents.json"));
  return withTempDir("procurement-reread-release-", (releaseDir) => {
    // A copy whose manifest names a work index the copy does not hold is replayed without that index.
    cpSync(givenReleaseDir, releaseDir, { recursive: true });
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const workIndexPresent = !manifest.work_index || existsSync(path.join(releaseDir, manifest.work_index.path));
    if (!workIndexPresent) {
      delete manifest.work_index;
      delete manifest.coverage?.work;
      writeFileSync(path.join(releaseDir, "procurement_documents.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    return replayRelease({ releaseDir, manifestBytes, workIndexPresent, documentsDir, keepOut, ocrRuns, ocrRunSeconds });
  });
}

async function replayRelease({ releaseDir, manifestBytes, workIndexPresent, documentsDir, keepOut, ocrRuns, ocrRunSeconds }) {
  const before = measure(releaseDir);
  const shaByUrl = new Map();
  for (const row of before.readings.values()) shaByUrl.set(row.official_url, row.sha256);
  const files = readdirSync(documentsDir).filter((name) => /^[a-f0-9]{64}$/.test(name));
  const sizes = files.sort().map((name) => [name, statSync(path.join(documentsDir, name)).size]);
  const documentBytes = sizes.reduce((sum, [, size]) => sum + size, 0);
  // The files of the rows the refresh will read again.
  const needed = new Set();
  for (const { shard } of readProcurementDocumentPublication(releaseDir).shards) {
    if (!shard.observation) continue;
    for (const row of shard.rows) {
      if (publishedRowRereadReason(row, { rulesVersion: NAVIGATOR_DOCUMENT_FACTS_VERSION })) needed.add(row.sha256);
    }
  }

  const reader = await documentReaderStatus();
  return withTempDir("procurement-reread-replay-", async (work) => {
    const listingsPath = path.join(work, "listings.json");
    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    let served = 0;
    const fromFiles = async (url) => {
      const file = path.join(documentsDir, String(shaByUrl.get(url) || "missing"));
      if (!existsSync(file)) return { ok: false, status: 404, finalUrl: url, headers: { get: () => null }, bytes: Buffer.from("not in the replay inputs") };
      const bytes = readFileSync(file);
      if (sha256Hex(bytes) !== path.basename(file)) throw new Error(`replay input ${path.basename(file)} is not the file its name says`);
      served += 1;
      return { ok: true, status: 200, finalUrl: url, headers: { get: () => null }, bytes };
    };
    const refuse = async (url) => ({ ok: false, status: 503, finalUrl: url, headers: { get: () => null }, bytes: Buffer.from("offline pass") });
    const run = (name, httpGet, { previous = releaseDir, ...options } = {}) => refreshOpenProcurementDocuments({
      listingsPath,
      previousSiteDataDir: previous,
      siteDataDir: path.join(work, name),
      stagingDir: path.join(work, "staging"),
      projectRoot: path.join(work, "root"),
      summaryOut: path.join(work, `${name}-summary.json`),
      pauseMs: 0,
      rereadFetchSeconds: 24 * 3600,
      httpGet,
      ...options,
    });

    const started = performance.now();
    const fetched = await run("from-files", fromFiles);
    const fetchSeconds = (performance.now() - started) / 1000;
    const afterFetch = measure(path.join(work, "from-files"));
    note(`read from files: ${fetched.rows_reread_from_fetch + fetched.rows_reread_from_cache} rows in ${Math.round(fetchSeconds)} s`);

    const cacheStarted = performance.now();
    const cached = await run("from-cache", refuse);
    const cacheSeconds = (performance.now() - cacheStarted) / 1000;
    const afterCache = measure(path.join(work, "from-cache"));
    note(`read from cache only: ${cached.rows_reread_from_cache} rows in ${Math.round(cacheSeconds)} s`);

    // Rows the first pass could cache must read the same from the cache as from the file.
    const differing = [];
    let compared = 0;
    for (const item of cached.reread) {
      const key = `${item.rfp_id}:${item.document_id}`;
      compared += 1;
      const { reading_receipt: leftReceipt, ...left } = afterFetch.readings.get(key);
      const { reading_receipt: rightReceipt, ...right } = afterCache.readings.get(key);
      if (stable(left) !== stable(right)) differing.push(key);
    }
    const changes = diffReadings(before.readings, afterFetch.readings);
    const pick = (summary) => {
      const { rows_reread_from_cache, rows_reread_from_fetch, rows_left_unread, rows_left_unread_reasons, ocr_pages_run, ocr_pages_deferred } = summary;
      return {
        rows_reread_from_cache,
        rows_reread_from_fetch,
        rows_left_unread,
        rows_left_unread_reasons,
        ocr_pages_run,
        ocr_pages_deferred,
        rows_stale_waiting_for_ocr: rowsLeftWaitingForOcr(summary, "rules_version"),
      };
    };

    // Each OCR run starts from the publication the run before left, as scheduled runs do.
    const ocrChain = [];
    let last = "from-files";
    let finalSummary = fetched;
    let final = afterFetch;
    for (let index = 1; index <= ocrRuns; index += 1) {
      const name = `ocr-run-${index}`;
      const runStarted = performance.now();
      const summary = await run(name, fromFiles, { previous: path.join(work, last), enableOcr: true, ...(ocrRunSeconds ? { ocrRunSeconds } : {}) });
      const measured = measure(path.join(work, name));
      const { counts } = measured;
      finalSummary = summary;
      final = measured;
      ocrChain.push({
        run: index,
        seconds: Math.round((performance.now() - runStarted) / 1000),
        ...pick(summary),
        ocr_applied_pages: counts.ocr_applied_pages,
        ocr_pending_pages: counts.ocr_pending_pages,
        facts_and_events_from_ocr: counts.facts_and_events_from_ocr,
      });
      last = name;
      note(`OCR run ${index}: ${summary.ocr_pages_run} pages read, ${counts.ocr_pending_pages} waiting, ${ocrChain.at(-1).seconds} s`);
    }
    if (keepOut) {
      mkdirSync(keepOut, { recursive: true });
      cpSync(path.join(work, last), keepOut, { recursive: true });
    }

    const pending = [afterFetch.counts.ocr_pending_pages, ...ocrChain.map((item) => item.ocr_pending_pages)];
    const staleWaitingForOcr = rowsLeftWaitingForOcr(finalSummary, "rules_version");
    const extractorWaitingForOcr = rowsLeftWaitingForOcr(finalSummary, "extractor_name");
    const staleRowsOutsideReviewedShards = final.counts.rows_below_current_rules - final.reviewedBelowCurrentRules;
    const checks = {
      every_needed_file_supplied: [...needed].every((sha) => existsSync(path.join(documentsDir, sha))),
      no_row_left_unread: rowsWaitingForOcr(finalSummary.rows_left_unread_reasons),
      rows_below_current_rules_are_only_reviewed_reference_rows: staleRowsOutsideReviewedShards === staleWaitingForOcr,
      no_word_or_spreadsheet_row_named_by_pdf_library: (final.counts.rows_to_read_again.extractor_name || 0) === extractorWaitingForOcr,
      cache_only_pass_reads_the_same_rows: differing.length === 0 && compared === fetched.rows_reread_from_fetch + fetched.rows_reread_from_cache
        && cached.rows_reread_from_fetch === 0,
      ...(ocrRuns ? {
        each_ocr_run_leaves_fewer_pages_waiting: ocrChain.every((item, index) => item.ocr_pages_run === 0 || item.ocr_pending_pages < pending[index]),
        no_ocr_page_is_read_twice: ocrChain.every((item, index) => item.ocr_applied_pages >= (index ? ocrChain[index - 1].ocr_applied_pages : afterFetch.counts.ocr_applied_pages)),
      } : {}),
    };
    return {
      schema: "cityscroll.procurement_document_reread_replay.v1",
      pilot_method: "pinned-replay",
      command: "node tools/replay_procurement_document_reread.mjs --release-dir <release> --documents-dir <files>"
        + (ocrRuns ? ` --ocr-runs ${ocrRuns}${ocrRunSeconds ? ` --ocr-run-seconds ${ocrRunSeconds}` : ""}` : ""),
      reader: { name: reader.name, version: reader.version, text_layer: reader.text_layer, ocr: reader.ocr },
      rules_version: NAVIGATOR_DOCUMENT_FACTS_VERSION,
      not_established: [
        "Whether each file is still served at the address on its row: the replay serves the files from disk.",
        "How long the scheduled run takes: read and OCR speed here are this machine's.",
        "How an open notice is observed: the replay observes none, so every row goes through the re-read pass.",
      ],
      inputs: {
        release_manifest_sha256: sha256Hex(manifestBytes),
        release_generated_at: JSON.parse(manifestBytes.toString("utf8")).generated_at,
        work_index: workIndexPresent ? "present" : "named by the manifest but not in the copy; replayed without it",
        document_files: files.length,
        document_bytes: documentBytes,
        // SHA-256 over one "<file sha256> <bytes>" line per file, in name order.
        document_set_sha256: sha256Hex(Buffer.from(sizes.map(([name, size]) => `${name} ${size}\n`).join(""))),
      },
      verdict: Object.values(checks).every(Boolean) ? "pass" : "fail",
      checks,
      before: before.counts,
      after_reading_files: { ...afterFetch.counts, run: pick(fetched), files_served: served, seconds: Math.round(fetchSeconds) },
      after_reading_cache_only: { ...afterCache.counts, run: pick(cached), seconds: Math.round(cacheSeconds) },
      cache_against_files: { rows_compared: compared, rows_differing: differing.length, examples: differing.slice(0, 5) },
      ...(ocrRuns ? { ocr_runs: ocrChain } : {}),
      facts_and_events: {
        value_changed: changes.value_changed.length,
        added: changes.added.length,
        removed: changes.removed.length,
        value_changes: changes.value_changed,
        added_examples: changes.added.slice(0, 12),
        removed_examples: changes.removed.slice(0, 12),
      },
    };
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const receipt = await replayProcurementDocumentReread(options);
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  if (options.receiptOut) {
    mkdirSync(path.dirname(options.receiptOut), { recursive: true });
    writeFileSync(options.receiptOut, text);
  }
  process.stdout.write(text);
  if (receipt.verdict !== "pass") process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
