#!/usr/bin/env node
// Measure the optional build-time projection of shared open-posting facts.
//
// Usage:
//   node tools/measure_money_open_posting_facts.mjs              # the committed v1 artifact
//   node tools/measure_money_open_posting_facts.mjs --fixture    # the retained offline capture
//   node tools/measure_money_open_posting_facts.mjs --snapshot <path>
//        [--json] [--out <dir>] [--consumers <n>] [--repeat <n>]
//
// Shadow prototype measurement, fully offline: the default reads the committed
// site/data/money_open_solicitations.json, --fixture rebuilds the snapshot from
// the retained City Record capture fixtures, and --snapshot measures any v1
// payload file. Nothing is published, no network is touched, and --out only
// writes scratch output (a measurement.json and a content-addressed object
// store proving unchanged facts blobs dedupe across builds).
//
// Reported per run: raw, gzip and brotli sizes of the v1 payload vs the facts
// projection; parse time of both; the repeated source-invariant re-derivation
// cost (the reader path every consumer currently repeats) vs a projection read
// pass; the same measurements scaled to the row and byte caps; and a verdict on
// whether reuse pays. The three default consumer passes are the digest compile,
// the alert atoms and the watch eligibility scans.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";

import {
  MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
  MONEY_OPEN_SOLICITATIONS_MAX_ROWS,
  buildMoneyOpenSolicitationsSnapshot,
} from "./lib/batch_precompute_snapshots.mjs";
import {
  buildMoneyOpenPostingFactsSnapshot,
  decideMoneyOpenPostingFactsReuse,
  postingFactsDigest,
} from "./lib/money_open_posting_facts.mjs";
import { projectDeadlinesFromNoticeRow } from "../site/procurement_deadline_projection.mjs";
import { createLocalObjectStore } from "./publish_data_release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEASUREMENT_SCHEMA = "cityscroll.money_open_posting_facts_measurement.v1";
const CAPTURE_NOW = new Date("2026-11-12T03:26:38.728Z");
const DEFAULT_CONSUMERS = 3;
const DEFAULT_REPEAT = 7;

function parseArgs(argv) {
  const out = { fixture: false, json: false, snapshot: null, out: null, consumers: DEFAULT_CONSUMERS, repeat: DEFAULT_REPEAT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--fixture") out.fixture = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--snapshot") out.snapshot = argv[++i];
    else if (arg === "--out") out.out = argv[++i];
    else if (arg === "--consumers") out.consumers = Math.max(1, Number(argv[++i]) || DEFAULT_CONSUMERS);
    else if (arg === "--repeat") out.repeat = Math.max(1, Number(argv[++i]) || DEFAULT_REPEAT);
    else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (out.fixture && out.snapshot) {
    console.error("--fixture and --snapshot are mutually exclusive");
    process.exit(2);
  }
  return out;
}

function medianMs(fn, repeat) {
  const samples = [];
  for (let i = 0; i < repeat; i += 1) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function loadSnapshot(args) {
  if (args.snapshot) {
    const payload = JSON.parse(await readFile(args.snapshot, "utf8"));
    return { source: "snapshot", snapshot: payload, rows: payload.notices || [] };
  }
  if (args.fixture) {
    const rows = JSON.parse(await readFile(path.join(ROOT, "test", "fixtures", "batch-precompute", "money_open_solicitations_raw.json"), "utf8"));
    const count = Number(JSON.parse(await readFile(path.join(ROOT, "test", "fixtures", "batch-precompute", "money_open_solicitations_count.json"), "utf8"))[0].n);
    const snapshot = buildMoneyOpenSolicitationsSnapshot({ rows, sourceCount: count }, { now: CAPTURE_NOW });
    return { source: "fixture", snapshot, rows: snapshot.notices };
  }
  const snapshot = JSON.parse(await readFile(path.join(ROOT, "site", "data", "money_open_solicitations.json"), "utf8"));
  return { source: "artifact", snapshot, rows: snapshot.notices || [] };
}

/** Pad the population to the row cap with unique ids and due dates across both DST sides. */
function scaleToRowCap(rows) {
  const seen = new Set(rows.map((row) => row.request_id));
  const scaled = [...rows];
  let sequence = 0;
  while (scaled.length < MONEY_OPEN_SOLICITATIONS_MAX_ROWS) {
    const template = rows[scaled.length % rows.length];
    let request_id;
    do {
      sequence += 1;
      request_id = String(30000000000 + sequence);
    } while (seen.has(request_id));
    seen.add(request_id);
    const dueDay = new Date(Date.UTC(2026, 11, 10 + (scaled.length % 300)));
    scaled.push({
      ...template,
      request_id,
      due_date: `${dueDay.toISOString().slice(0, 10)}T10:00:00.000`,
    });
  }
  return scaled.slice(0, MONEY_OPEN_SOLICITATIONS_MAX_ROWS);
}

function measurePopulation(snapshot, rows, repeat) {
  const payloadText = `${JSON.stringify(snapshot, null, 2)}\n`;
  const payloadBytes = Buffer.from(payloadText, "utf8");
  const facts = buildMoneyOpenPostingFactsSnapshot(snapshot);
  const factsText = JSON.stringify(facts);
  const factsBytes = Buffer.from(factsText, "utf8");
  const factsJson = JSON.parse(factsText);
  const rederive = () => {
    for (const row of rows) projectDeadlinesFromNoticeRow(row);
  };
  const factsLookup = () => {
    for (const fact of Object.values(facts.facts)) {
      const date = fact.due.date; // the read a consumer performs instead of re-parsing
      if (date == null) continue;
    }
  };
  return {
    payload_bytes: payloadBytes.length,
    facts_bytes: factsBytes.length,
    payload_gzip_bytes: gzipSync(payloadBytes).length,
    facts_gzip_bytes: gzipSync(factsBytes).length,
    payload_brotli_bytes: brotliCompressSync(payloadBytes).length,
    facts_brotli_bytes: brotliCompressSync(factsBytes).length,
    payload_sha256: sha256Hex(payloadBytes),
    facts_sha256: postingFactsDigest(facts),
    facts,
    factsJson,
    timings_ms: {
      payload_parse_median: medianMs(() => JSON.parse(payloadText), repeat),
      facts_parse_median: medianMs(() => JSON.parse(factsText), repeat),
      rederive_pass_median: medianMs(rederive, repeat),
      facts_lookup_pass_median: medianMs(factsLookup, repeat),
      facts_build: medianMs(() => buildMoneyOpenPostingFactsSnapshot(snapshot), Math.max(3, Math.min(repeat, 5))),
    },
  };
}

/**
 * Content-addressed scale experiment in the existing data-plane object format:
 * two builds of the facts (one row changed) share the store under objects/<sha256>,
 * and re-putting the unchanged projection is skipped instead of rewritten.
 */
async function contentAddressedExperiment(facts, rows, sourceCount, outDir) {
  const store = createLocalObjectStore(path.join(outDir, "object-store"));
  const putBlob = async (projection) => {
    const digest = postingFactsDigest(projection);
    const key = `objects/${digest}`;
    if (await store.has(key)) return { key, written: false };
    await store.put(key, Buffer.from(JSON.stringify(projection), "utf8"));
    return { key, written: true };
  };
  let blobsWritten = 0;
  let unchangedSkipped = 0;
  const first = await putBlob(facts);
  first.written ? (blobsWritten += 1) : (unchangedSkipped += 1);
  const changedRows = rows.map((row, index) => (
    index === 0 ? { ...row, due_date: "2026-12-31T10:00:00.000" } : row
  ));
  const secondSnapshot = buildMoneyOpenSolicitationsSnapshot({ rows: changedRows, sourceCount }, { now: CAPTURE_NOW });
  const second = await putBlob(buildMoneyOpenPostingFactsSnapshot(secondSnapshot));
  second.written ? (blobsWritten += 1) : (unchangedSkipped += 1);
  const repeatFirst = await putBlob(facts);
  repeatFirst.written ? (blobsWritten += 1) : (unchangedSkipped += 1);
  return { blobs_written: blobsWritten, unchanged_blobs_skipped: unchangedSkipped };
}

function printReport(report, args) {
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const { sizes, timings_ms: t, row_cap: cap, work_avoided: work, reuse } = report;
  console.log(`source: ${report.source} (${report.rows} rows, ${report.facts_count} facts)`);
  console.log(`sizes: payload ${sizes.payload_bytes} B (gzip ${sizes.payload_gzip_bytes}, brotli ${sizes.payload_brotli_bytes})`);
  console.log(`       facts   ${sizes.facts_bytes} B (gzip ${sizes.facts_gzip_bytes}, brotli ${sizes.facts_brotli_bytes}) — ${(sizes.facts_share_of_payload * 100).toFixed(1)}% of payload`);
  console.log(`parse:  payload ${t.payload_parse_median.toFixed(3)} ms, facts ${t.facts_parse_median.toFixed(3)} ms (medians of ${args.repeat})`);
  console.log(`work:   re-derive pass ${t.rederive_pass_median.toFixed(3)} ms vs facts read pass ${t.facts_lookup_pass_median.toFixed(3)} ms`);
  console.log(`        avoided ${work.per_pass_ms.toFixed(3)} ms/pass (${work.per_row_us.toFixed(1)} µs/row) × ${work.consumers} consumer passes = ${work.per_build_day_ms.toFixed(1)} ms/build-day`);
  console.log(`caps:   at ${cap.rows} rows the facts are ${cap.facts_bytes} B (gzip ${cap.facts_gzip_bytes}) — ${cap.within_byte_cap ? "within" : "OVER"} the ${report.caps.byte_cap} B byte cap`);
  console.log(`        work avoided at cap: ${cap.work_avoided_per_pass_ms.toFixed(3)} ms/pass`);
  console.log(`reuse:  ${reuse.verdict} (${reuse.scope})`);
  if (reuse.sidecar_transport.compressed_share_of_payload != null) {
    console.log(`        as a shipped sidecar: ${reuse.sidecar_transport.verdict} — compressed facts are ${(reuse.sidecar_transport.compressed_share_of_payload * 100).toFixed(1)}% of the compressed payload`);
  }
  for (const reason of reuse.reasons) console.log(`        - ${reason}`);
  if (report.content_addressed_reuse) {
    console.log(`store:  ${report.content_addressed_reuse.blobs_written} blob(s) written, ${report.content_addressed_reuse.unchanged_blobs_skipped} unchanged blob(s) reused`);
  }
  console.log(`digests: payload ${report.digests.payload_sha256.slice(0, 12)}… facts ${report.digests.facts_sha256.slice(0, 12)}…`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { source, snapshot, rows } = await loadSnapshot(args);
  const measured = measurePopulation(snapshot, rows, args.repeat);
  const facts = measured.facts;

  const capRows = scaleToRowCap(rows);
  const capSourceCount = capRows.length;
  const capSnapshot = buildMoneyOpenSolicitationsSnapshot(
    { rows: capRows, sourceCount: capSourceCount },
    { now: CAPTURE_NOW, postingFacts: true },
  );
  const capMeasured = measurePopulation(capSnapshot, capSnapshot.notices, args.repeat);

  const perPassMs = measured.timings_ms.rederive_pass_median - measured.timings_ms.facts_lookup_pass_median;
  const report = {
    schema: MEASUREMENT_SCHEMA,
    source,
    rows: rows.length,
    facts_count: facts.count,
    caps: { row_cap: MONEY_OPEN_SOLICITATIONS_MAX_ROWS, byte_cap: MONEY_OPEN_SOLICITATIONS_MAX_BYTES },
    sizes: {
      payload_bytes: measured.payload_bytes,
      facts_bytes: measured.facts_bytes,
      payload_gzip_bytes: measured.payload_gzip_bytes,
      facts_gzip_bytes: measured.facts_gzip_bytes,
      payload_brotli_bytes: measured.payload_brotli_bytes,
      facts_brotli_bytes: measured.facts_brotli_bytes,
      facts_share_of_payload: measured.facts_bytes / measured.payload_bytes,
    },
    timings_ms: measured.timings_ms,
    row_cap: {
      rows: capMeasured.facts.count,
      facts_bytes: capMeasured.facts_bytes,
      facts_gzip_bytes: capMeasured.facts_gzip_bytes,
      within_byte_cap: capMeasured.facts_bytes <= MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
      timings_ms: {
        rederive_pass_median: capMeasured.timings_ms.rederive_pass_median,
        facts_lookup_pass_median: capMeasured.timings_ms.facts_lookup_pass_median,
        facts_parse_median: capMeasured.timings_ms.facts_parse_median,
        payload_parse_median: capMeasured.timings_ms.payload_parse_median,
      },
      work_avoided_per_pass_ms: capMeasured.timings_ms.rederive_pass_median - capMeasured.timings_ms.facts_lookup_pass_median,
    },
    work_avoided: {
      per_pass_ms: perPassMs,
      per_row_us: rows.length ? (perPassMs * 1000) / rows.length : 0,
      consumers: args.consumers,
      per_build_day_ms: perPassMs * args.consumers,
    },
    digests: {
      payload_sha256: measured.payload_sha256,
      facts_sha256: measured.facts_sha256,
      facts_sha256_row_cap: capMeasured.facts_sha256,
    },
    content_addressed_reuse: null,
  };

  if (args.out) {
    report.content_addressed_reuse = await contentAddressedExperiment(
      facts,
      rows,
      Number(rows.length),
      args.out,
    );
  }

  const projectionCostMs = measured.timings_ms.facts_build
    + measured.timings_ms.facts_parse_median
    + measured.timings_ms.facts_lookup_pass_median;
  report.reuse = decideMoneyOpenPostingFactsReuse({
    row_count: rows.length,
    consumers: args.consumers,
    projection_bytes: measured.facts_bytes,
    payload_bytes: measured.payload_bytes,
    byte_cap: MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
    projection_cost_ms: projectionCostMs,
    repeated_rederive_ms: measured.timings_ms.rederive_pass_median * args.consumers,
    projection_gzip_bytes: measured.facts_gzip_bytes,
    payload_gzip_bytes: measured.payload_gzip_bytes,
  });

  if (args.out) {
    await mkdir(args.out, { recursive: true });
    await writeFile(path.join(args.out, "measurement.json"), `${JSON.stringify(report, null, 2)}\n`);
  }

  printReport(report, args);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
