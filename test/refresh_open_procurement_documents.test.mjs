import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLocalObjectStore, publishDatasetRelease } from "../tools/publish_data_release.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import { readProcurementDocumentPublication } from "../tools/publish_procurement_documents.mjs";
import {
  DEFAULT_OCR_RUN_SECONDS,
  hydrateActiveProcurementDocuments,
  refreshSummaryLine,
  refreshOpenProcurementDocuments as refreshOpenProcurementDocumentsProduction,
  selectCorroboratedOpenTargets,
  buildSubjectDigest,
  documentPrecedence,
  stageMergedProcurementPublication,
} from "../tools/refresh_open_procurement_documents.mjs";
import { detectFileKind, runWithDocumentReader } from "../warehouse/lib/document_reader.mjs";
import { readingFromPageTexts, withStandIn } from "./helpers/document_reader_stand_in.mjs";
import * as standInReader from "./helpers/document_reader_stand_in.mjs";
import { Worker } from "node:worker_threads";
import { inflateRawSync } from "node:zlib";

function zipEntryTexts(buf) {
  const end = buf.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) return [];
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) break;
    const method = buf.readUInt16LE(at + 10);
    const packedSize = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extra = buf.readUInt16LE(at + 30);
    const comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    const nameAtLocal = buf.readUInt16LE(local + 26);
    const extraAtLocal = buf.readUInt16LE(local + 28);
    const start = local + 30 + nameAtLocal + extraAtLocal;
    const packed = buf.subarray(start, start + packedSize);
    const body = method === 0 ? packed : inflateRawSync(packed);
    entries.push([name, body.toString("utf8")]);
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

function officeReading(request, kind, textLayer) {
  const files = Object.fromEntries(zipEntryTexts(Buffer.from(request.bytes)));
  if (kind === "docx") {
    const xml = files["word/document.xml"] || "";
    const paragraphs = [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((match) => match[1]);
    return readingFromPageTexts({
      sha256: request.sha256, bytes: request.bytes.length, kind, textLayer, pages: [paragraphs.join("\n") || " "],
    });
  }
  const workbook = files["xl/workbook.xml"] || "";
  const names = [...workbook.matchAll(/name="([^"]+)"/g)].map((match) => match[1]);
  const hidden = [...workbook.matchAll(/name="([^"]+)"[^>]*state="([^"]+)"/g)];
  const hiddenNames = new Set(hidden.filter((match) => match[2] === "hidden").map((match) => match[1]));
  const sheets = names.map((name, index) => {
    const xml = files[`xl/worksheets/sheet${index + 1}.xml`] || "";
    const rows = [...xml.matchAll(/<row>(.*?)<\/row>/g)].map((row) => [...row[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((cell) => cell[1]));
    return {
      index: index + 1, name, hidden: hiddenNames.has(name), row_count: rows.length,
      column_count: rows.reduce((most, row) => Math.max(most, row.length), 0), rows, truncated: false,
    };
  });
  return readingFromPageTexts({
    sha256: request.sha256, bytes: request.bytes.length, kind, textLayer,
    pages: sheets.map((sheet) => ({ text: sheet.rows.map((row) => row.join("\t")).join("\n"), method: "xlsx_cells", ocr_required: false })),
    sheets,
  });
}

const LOW_SIGNAL_LABEL = /\b(?:drawings?|plans?|blueprints?|photos?|photographs?|sign[-\s]*in|attendance(?:\s+(?:sheet|list))?|how\s+to\s+find|responding\s+to\s+rfx|vendor\s+account|job\s+aid|survey\s+report|asbestos|lead\s+paint|vendor\s+guides?|presentations?)\b/i;
const ocrFailureCounts = new Map();

function readingFromExtractor(request, extracted, { ocrPageImpl, textLayer }) {
  const sourcePages = extracted?.pages || [];
  const skipped = Boolean(request.ocr?.skipLowSignalLabels && LOW_SIGNAL_LABEL.test(request.label || ""));
  let left = request.ocr?.maxNewPages ?? sourcePages.length;
  let run = 0;
  let failed = 0;
  let failedPending = 0;
  const pending = [];
  const givenUp = [];
  const pages = sourcePages.map((page, index) => {
    const number = page.page_number || index + 1;
    const layer = page.ocr_required
      ? { text: page.text || "", method: "none", ocr_required: true, layout_text: page.layout_text || "" }
      : { text: page.text || "", method: "text_layer", ocr_required: false, layout_text: page.layout_text || page.text || "" };
    if (skipped || request.ocr?.mode !== "flagged" || !page.ocr_required) return layer;
    const failureKey = `${request.cacheDir || ""}:${request.sha256}:${number}`;
    if ((ocrFailureCounts.get(failureKey) || 0) >= 3) {
      givenUp.push(number);
      failed += 1;
      return { text: "", method: "none", ocr_required: true, layout_text: "" };
    }
    if (left <= 0 || (request.ocr.shouldContinue && !request.ocr.shouldContinue())) {
      pending.push(number);
      return { text: "", method: "none", ocr_required: true, layout_text: "" };
    }
    left -= 1;
    try {
      const text = ocrPageImpl ? ocrPageImpl({ pageNumber: number }) : "";
      run += 1;
      if (!text) return { text: "", method: "none", ocr_required: true, layout_text: "" };
      return { text, method: "ocr", ocr_required: false, ocr_attempted: true, text_layer_text: page.text || "", layout_text: page.layout_text || "" };
    } catch {
      failed += 1;
      const tries = (ocrFailureCounts.get(failureKey) || 0) + 1;
      ocrFailureCounts.set(failureKey, tries);
      if (tries >= 3) givenUp.push(number);
      else {
        pending.push(number);
        failedPending += 1;
      }
      return { text: "", method: "none", ocr_required: true, layout_text: "" };
    }
  });
  const unread = pending.length + givenUp.length > 0;
  return readingFromPageTexts({
    sha256: request.sha256, bytes: request.bytes.length, textLayer, ocr: skipped ? null : "stand-in-ocr",
    pages, status: extracted?.status === "extract_failed" ? "failed" : (unread || skipped ? "partial" : "ok"),
    reason: extracted?.status === "extract_failed" ? (extracted.reason || "extract_failed") : (skipped ? "skipped_low_signal_label" : (unread ? "ocr_pending" : null)),
    ocrPending: pending, ocrGivenUp: givenUp, ocrLabelSkipped: skipped,
    pagesOcrPending: pending.length - failedPending, pagesOcrFailed: failed, ocrPagesRun: run,
  });
}

async function refreshOpenProcurementDocuments(options = {}) {
  const { extractor, ocrPageImpl, pdfLibraryVersion, officeTextLayer, readerIdentity, ...rest } = options;
  if (!extractor && !ocrPageImpl && !pdfLibraryVersion && !officeTextLayer && !readerIdentity) {
    return refreshOpenProcurementDocumentsProduction(options);
  }
  const textLayer = pdfLibraryVersion || "test-pdf 1.0";
  const reader = readerIdentity ? { ...standInReader, readerIdentity } : standInReader;
  return runWithDocumentReader(reader, () => withStandIn({
    textLayer,
    ocr: textLayer === "unavailable" ? null : "stand-in-ocr",
    read: async (request) => {
      const kind = detectFileKind(Buffer.from(request.bytes));
      // As the production reader does, an office reading names its own tier, never the PDF text library.
      if (kind === "docx" || kind === "xlsx") return officeReading(request, kind, officeTextLayer || (kind === "docx" ? "docx_xml" : "xlsx_cells"));
      if (kind !== "pdf") {
        return readingFromPageTexts({
          sha256: request.sha256, bytes: request.bytes.length, kind, status: "unsupported",
          reason: kind === "doc" ? "legacy_office_file" : "unknown_signature", pages: [], textLayer,
        });
      }
      const extracted = extractor ? await extractor(request.bytes, { label: request.label }) : { status: "ok", pages: [] };
      if (extracted?.status && extracted.status !== "ok") {
        return readingFromPageTexts({
          sha256: request.sha256, bytes: request.bytes.length, status: "failed", reason: extracted.reason || "extract_failed", pages: [], textLayer,
        });
      }
      return readingFromExtractor(request, extracted, { ocrPageImpl, textLayer });
    },
  }, () => refreshOpenProcurementDocumentsProduction(rest)));
}
import { NAVIGATOR_DOCUMENT_FACTS_VERSION } from "../warehouse/lib/navigator_rfx_document_facts.mjs";
import { extractionKeyString } from "../warehouse/lib/navigator_rfx_documents.mjs";
import { openStagedExtractions } from "../warehouse/lib/navigator_staged_extractions.mjs";
import { buildProcurementWorkIndex } from "../warehouse/lib/navigator_rfx_work_index.mjs";
import { buildOpenNoticeDocumentListings } from "../tools/lib/open_notice_document_listing.mjs";
import { textDocx, textXlsx } from "./helpers/office_files.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DATA = path.join(ROOT, "test/fixtures/procurement_documents_publication");
const MINIMAL_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function sampleNavigatorHtml(rfpId, displayedId, docId, label) {
  return `<!doctype html><html><head><title>Sample (${displayedId}) - Lot : 1 / Round : 1: PASSPort</title></head><body>`
    + `<a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=${docId}">${label}</a>`
    + `</body></html>`;
}

test("selectCorroboratedOpenTargets extracts distinct numeric rfp_ids and notice bindings within maxTargets", () => {
  const listings = {
    notices: [
      {
        request_id: "20261201001",
        notice_id: "notice:20261201001",
        coverage: {
          documents_listed: {
            state: "available",
            data: { rfp_id: "39100", basis: ["pin_equals_epin", "title_exact"] },
          },
        },
      },
      {
        request_id: "20261201002",
        notice_id: "notice:20261201002",
        coverage: {
          documents_listed: {
            state: "missing",
            data: { reason_code: "pin_not_joined", rfp_id: null },
          },
        },
      },
      {
        request_id: "20261201003",
        notice_id: "notice:20261201003",
        coverage: {
          documents_listed: {
            state: "available",
            data: { rfp_id: "38500", basis: ["pin_equals_epin"] },
          },
        },
      },
      {
        request_id: "20261201004",
        notice_id: "notice:20261201004",
        coverage: {
          documents_listed: {
            state: "available",
            data: { rfp_id: "39200", basis: ["pin_equals_epin"] },
          },
        },
      },
    ],
  };

  const limited = selectCorroboratedOpenTargets(listings, { maxTargets: 2 });
  assert.deepEqual([...limited.rfpIds], ["38500", "39100"]);
  assert.equal(limited.subjectsByNoticeId.get("notice:20261201001")?.rfp_id, "39100");
  assert.equal(limited.subjectsByNoticeId.get("notice:20261201003")?.rfp_id, "38500");
  assert.equal(limited.subjectsByNoticeId.has("notice:20261201004"), false);
});

function availableNotice(requestId, data, sourceName = null) {
  return {
    request_id: requestId,
    notice_id: `notice:${requestId}`,
    coverage: {
      documents_listed: {
        state: "available",
        ...(sourceName ? { source: { name: sourceName } } : {}),
        data,
      },
    },
  };
}

test("default target selection keeps every available PASSPort and City Record listing in the open population", () => {
  const notices = [];
  for (let index = 0; index < 80; index += 1) {
    const requestId = String(20261000001 + index);
    notices.push(availableNotice(requestId, { rfp_id: String(38000 + index), basis: ["pin_equals_epin"] }));
  }
  for (let index = 0; index < 40; index += 1) {
    const requestId = String(20262000001 + index);
    notices.push(availableNotice(requestId, {
      rfp_id: null,
      official_notice_url: `https://a856-cityrecord.nyc.gov/RequestDetail/${requestId}`,
      files: [{ document_id: String(700000 + index), official_url: `https://a856-cityrecord.nyc.gov/Search/GetFile?documentId=${700000 + index}` }],
    }, "city_record_online"));
  }
  const selected = selectCorroboratedOpenTargets({ notices });
  assert.equal(selected.rfpIds.length, 80);
  assert.equal(selected.cityRecordTargets.length, 40);
  assert.equal(selected.subjectsByNoticeId.size, 120);
});

test("a tight cap still admits City Record listings when PASSPort notices are listed first", () => {
  const notices = ["39100", "38500", "39200"].map((rfpId, index) => availableNotice(
    String(20261201001 + index),
    { rfp_id: rfpId, basis: ["pin_equals_epin"] },
  ));
  notices.push(availableNotice("20261202001", {
    rfp_id: null,
    files: [{ document_id: "1", official_url: "https://a856-cityrecord.nyc.gov/Search/GetFile?documentId=1" }],
  }, "city_record_online"));
  notices.push(availableNotice("20261202002", {
    rfp_id: null,
    files: [{ document_id: "2", official_url: "https://a856-cityrecord.nyc.gov/Search/GetFile?documentId=2" }],
  }, "city_record_online"));
  const selected = selectCorroboratedOpenTargets({ notices }, { maxTargets: 3 });
  assert.equal(selected.rfpIds.length, 2);
  assert.equal(selected.cityRecordTargets.length, 1);
  assert.equal(selected.cityRecordTargets[0].requestId, "20261202001");
  assert.equal(selected.subjectsByNoticeId.has("notice:20261201003"), false);
  assert.equal(selected.subjectsByNoticeId.get("notice:20261202001")?.rfp_id, "cr-20261202001");
});

test("merged publication emits digests for a PASSPort budget and a City Record shard bound without an rfp id", () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-digest-bind-"));
  try {
    const passportShard = {
      subject: {
        rfp_id: "38283",
        fields: {
          budget: {
            meaning: "solicitation_budget",
            origin: "published",
            raw: "2,000,000.00",
            amount_usd: 2000000,
            currency: "USD",
            source_ref: "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/38283#body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpEpv",
          },
        },
      },
      observation: { verified_fetches: 1 },
      rows: [{ document_id: "90038283", label: "Solicitation document", facts: [], events: [], sections: [] }],
    };
    const cityShard = {
      subject: {
        rfp_id: "cr-20261299001",
        request_id: "20261299001",
        source_publisher: "city_record_online",
      },
      observation: { verified_fetches: 1 },
      rows: [{ document_id: "9944001", label: "City Record package", facts: [], events: [], sections: [] }],
    };
    const staged = stageMergedProcurementPublication({
      observedShards: new Map([
        ["38283", passportShard],
        ["cr-20261299001", cityShard],
      ]),
      observedSubjects: new Map([
        ["notice:20261238001", { rfp_id: "38283", binding: "corroborated", basis: ["pin_equals_epin"] }],
        ["notice:20261299001", { rfp_id: null, binding: "corroborated", basis: ["city_record_request_page_observed"] }],
      ]),
      publicationDir: path.join(root, "publication"),
      generatedAt: "2026-12-16T12:00:00.000Z",
    });
    assert.equal(staged.manifest.subject_digests["notice:20261238001"].estimated_value_usd, 2000000);
    assert.equal(staged.manifest.subjects["notice:20261299001"].rfp_id, "cr-20261299001");
    assert.equal(staged.manifest.subject_digests["notice:20261299001"].rfp_id, "cr-20261299001");
    assert.equal(staged.manifest.subject_digests["notice:20261299001"].estimated_value_usd, null);
    assert.equal(staged.manifest.subject_digests["notice:20261238001"].estimated_value_source_ref, passportShard.subject.fields.budget.source_ref);
    assert.equal(staged.manifest.subject_digests["notice:20261299001"].packet_estimate, null);
    assert.equal(staged.manifest.subject_digests["notice:20261299001"].documents_read, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refresh publishes a PASSPort estimated value and a City Record digest from available listings", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-epv-crol-"));
  try {
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const summaryOut = path.join(root, "summary.json");
    const docUrl = "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=20261299001&documentId=9944001";
    writeFileSync(listingsPath, JSON.stringify({
      notices: [
        availableNotice("20261238001", {
          rfp_id: "38283",
          basis: ["pin_equals_epin"],
        }),
        availableNotice("20261299001", {
          rfp_id: null,
          official_notice_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261299001",
          files: [{
            document_id: "9944001",
            name: "Synthetic City Record Package",
            official_url: docUrl,
          }],
        }, "city_record_online"),
      ],
    }));
    writeFileSync(rfxDumpPath, `var public_rfx_data = ${JSON.stringify([[
      "38283",
      "038283",
      "Goods",
      "Request for Proposals",
      "84627B3828",
      "Anonymized public solicitation",
      "Department of Citywide Administrative Services",
      "Released",
      "12/01/2026",
      "01/15/2027 2:00:00 PM",
    ]])};\n`);
    const navigatorHtml = readFileSync(path.join(ROOT, "test/fixtures/navigator_rfx_documents/estimated-procurement-value.html"));
    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const summary = await refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      httpGet: async (url, request) => {
        if (request?.kind === "navigator") {
          return { ok: true, status: 200, finalUrl: url, headers: { get: () => "text/html" }, bytes: navigatorHtml };
        }
        if (request?.kind === "document" || url === docUrl) {
          return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdfBytes };
        }
        return { ok: false, failure: { type: "http_error", status: 404, request_url: url } };
      },
      extractor: async () => ({
        status: "ok",
        reason: null,
        method: "pdf_text_layer_per_page",
        pdf_library: "test-pdf 1.0",
        pages: [{ page_number: 1, text: "Public solicitation text.", ocr_required: false, ocr_attempted: false }],
      }),
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-16T15:00:00.000Z",
    });
    assert.equal(summary.passport_targets_selected, 1);
    assert.equal(summary.city_record_targets_selected, 1);
    const publication = readProcurementDocumentPublication(siteDataDir);
    const passport = publication.manifest.subject_digests["notice:20261238001"];
    const city = publication.manifest.subject_digests["notice:20261299001"];
    assert.equal(passport.estimated_value_usd, 2000000);
    assert.equal(passport.documents_read, 1);
    assert.equal(city.rfp_id, "cr-20261299001");
    assert.equal(city.documents_read, 1);
    assert.equal(city.estimated_value_usd, null);
    const passportShard = publication.shards.find((item) => item.entry.rfp_id === "38283").shard;
    assert.equal(passportShard.subject.fields.budget.origin, "published");
    assert.equal(passportShard.subject.fields.budget.meaning, "solicitation_budget");
    assert.equal(passportShard.subject.fields.budget.amount_usd, 2000000);
    assert.equal(passportShard.subject.fields.budget.raw, "2,000,000.00");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refreshOpenProcurementDocuments preserves pinned shards and section text while adding newly observed open notices", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-open-proc-docs-"));
  try {
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const summaryOut = path.join(root, "summary.json");

    cpSync(path.join(PUBLIC_DATA, "procurement_documents.json"), path.join(siteDataDir, "procurement_documents.json"));
    cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(siteDataDir, "procurement_documents"), { recursive: true });

    const initialPublication = readProcurementDocumentPublication(siteDataDir);
    const initialShardCount = initialPublication.shards.length;
    const initialSubjectCount = Object.keys(initialPublication.manifest.subjects || {}).length;
    const originalParksBytes = readFileSync(path.join(PUBLIC_DATA, "procurement_documents/rfx-37728.json"));
    const originalMeridianBytes = readFileSync(path.join(PUBLIC_DATA, "procurement_documents/rfx-38439.json"));

    writeFileSync(listingsPath, JSON.stringify({
      notices: [
        {
          request_id: "20261201001",
          notice_id: "notice:20261201001",
          coverage: {
            documents_listed: {
              state: "available",
              data: {
                rfp_id: "39901",
                basis: ["pin_equals_epin", "title_exact", "release_date_equal", "due_datetime_equal", "single_feed_row_for_epin", "navigator_round_observed", "navigator_displayed_id_equals_bpm_id_numeric"],
              },
            },
          },
        },
        {
          request_id: "20261201002",
          notice_id: "notice:20261201002",
          coverage: {
            documents_listed: {
              state: "available",
              data: {
                rfp_id: "39902",
                basis: ["pin_equals_epin"],
              },
            },
          },
        },
      ],
    }));

    writeFileSync(rfxDumpPath, `var public_rfx_data = ${JSON.stringify([
      [
        "39901",
        "039901",
        "Construction",
        "Construction Services",
        "85027B0001",
        "Sample Open Solicitation",
        "Design and Construction",
        "Released",
        "12/01/2026",
        "01/15/2027 2:00:00 PM",
      ],
      [
        "39902",
        "039902",
        "Construction",
        "Construction Services",
        "85027B0002",
        "Failing Download Solicitation",
        "Design and Construction",
        "Released",
        "12/01/2026",
        "01/16/2027 2:00:00 PM",
      ],
    ])};\n`);

    const makeHeaders = (contentType) => ({ get: (key) => (key.toLowerCase() === "content-type" ? contentType : null) });
    const httpGet = async (url, request) => {
      if (request.kind === "navigator" && url.endsWith("/39901")) {
        return {
          ok: true,
          status: 200,
          finalUrl: url,
          headers: makeHeaders("text/html"),
          bytes: Buffer.from(sampleNavigatorHtml("39901", "039901", "990001", "Request for Proposals.pdf")),
        };
      }
      if (request.kind === "document" && url.includes("documentId=990001")) {
        return {
          ok: true,
          status: 200,
          finalUrl: url,
          headers: makeHeaders("application/pdf"),
          bytes: MINIMAL_PDF,
        };
      }
      return { ok: false, failure: { type: "http_error", status: 503, request_url: url } };
    };

    const extractor = async () => ({
      status: "ok",
      reason: null,
      method: "pdf_text_layer_per_page",
      pdf_library: "test-pdf 1.0",
      pages: [
        {
          page_number: 1,
          status: "ok",
          reason: null,
          text: "All bids must be submitted via PASSPort. Proposers must complete the Schedule B – M/WBE Utilization Plan and submit it with their proposal.",
          ocr_required: false,
          ocr_attempted: false,
        },
        {
          page_number: 2,
          status: "ok",
          reason: null,
          text: "The M/WBE goal for this project is 30%. This contract is subject to New York State Labor Law Section 220 prevailing wage rates.",
          ocr_required: false,
          ocr_attempted: false,
        },
      ],
    });

    const first = await refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      httpGet,
      extractor,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-08T19:00:00.000Z",
    });

    assert.equal(first.targets_selected, 2);
    assert.equal(first.observed_shards, 1);
    assert.equal(first.added_shards, 1);
    assert.equal(first.preserved_shards, initialShardCount);
    assert.equal(first.failure_count, 1);
    assert.equal(first.total_subjects, initialSubjectCount + 1);
    assert.ok(existsSync(summaryOut));

    const publication = readProcurementDocumentPublication(siteDataDir);
    assert.equal(publication.shards[0].entry.rfp_id, "37728");
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(originalParksBytes));
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-38439.json")).equals(originalMeridianBytes));
    assert.ok(existsSync(path.join(siteDataDir, "procurement_documents/rfx-37728/sections.json")));
    assert.equal(publication.manifest.subjects["notice:20261015010"]?.rfp_id, "37728");
    assert.equal(publication.manifest.subjects["notice:20261019013"]?.rfp_id, "38439");
    assert.equal(publication.manifest.subjects["notice:20261201001"]?.rfp_id, "39901");
    assert.equal(publication.manifest.subjects["notice:20261201002"], undefined);

    const openShard = publication.shards.find((item) => item.entry.rfp_id === "39901")?.shard;
    assert.ok(openShard);
    assert.equal(openShard.rows.length, 1);
    assert.deepEqual(
      openShard.rows[0].facts.map((fact) => fact.id),
      ["mwbe-participation-goal", "mwbe-utilization-plan", "submission-channel", "labor-law"],
    );

    // Second run reuses cached extraction and fact projection without re-running extraction.
    const second = await refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      httpGet,
      extractor: () => { throw new Error("should have used extraction cache"); },
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-08T20:00:00.000Z",
    });
    assert.equal(second.extraction_cache_misses, 0);
    assert.equal(second.fact_cache_hits, 1);
    assert.equal(second.total_subjects, initialSubjectCount + 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refreshOpenProcurementDocuments observes and publishes City Record direct attachment shards (cr-<request_id>)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-open-cr-docs-"));
  try {
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const listingsPath = path.join(root, "listings.json");
    const summaryOut = path.join(root, "summary.json");

    cpSync(path.join(PUBLIC_DATA, "procurement_documents.json"), path.join(siteDataDir, "procurement_documents.json"));
    cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(siteDataDir, "procurement_documents"), { recursive: true });
    const initialSubjectCount = Object.keys(readProcurementDocumentPublication(siteDataDir).manifest.subjects || {}).length;

    const docUrl = "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=20261299099&documentId=9944825";
    writeFileSync(listingsPath, JSON.stringify({
      notices: [
        {
          request_id: "20261299099",
          notice_id: "notice:20261299099",
          coverage: {
            documents_listed: {
              state: "available",
              source: { name: "city_record_online" },
              data: {
                binding: "corroborated",
                rfp_id: null,
                navigator_url: null,
                official_notice_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261299099",
                basis: ["city_record_request_page_observed", "city_record_attachment_request_id_matches"],
                files: [{
                  document_id: "9944825",
                  name: "Synthetic City Record Package",
                  file_kind: "pdf",
                  size_bytes: 1024,
                  page_state: "measured",
                  page_count: 2,
                  official_url: docUrl,
                }],
              },
            },
          },
        },
      ],
    }));

    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const summary = await refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      pauseMs: 0,
      httpGet: async (url) => {
        assert.equal(url, docUrl);
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdfBytes };
      },
      extractor: async () => ({
        status: "ok",
        reason: null,
        method: "pdf_text_layer_per_page",
        pdf_library: "test-pdf 1.0",
        pages: [{ page_number: 1, text: "The M/WBE goal for this project is 20%. Bids must be submitted via PASSPort.", ocr_required: false, ocr_attempted: false }],
      }),
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-08T21:30:00.000Z",
    });

    assert.equal(summary.city_record_targets_selected, 1);
    assert.equal(summary.observed_shards, 1);
    assert.equal(summary.total_subjects, initialSubjectCount + 1);

    const pub = readProcurementDocumentPublication(siteDataDir);
    assert.equal(pub.manifest.subjects["notice:20261299099"]?.rfp_id, "cr-20261299099");
    const digest = pub.manifest.subject_digests?.["notice:20261299099"];
    assert.ok(digest, "must emit compact subject_digests entry");
    assert.equal(digest.mwbe_goal_pct, 20);
    assert.equal(digest.submission_channel, "PASSPort");
    assert.equal(digest.facts_count, 2);
    const crShard = pub.shards.find((item) => item.entry.rfp_id === "cr-20261299099");
    assert.ok(crShard);
    assert.equal(crShard.entry.path, "procurement_documents/cr-20261299099.json");
    assert.equal(crShard.shard.subject.source_publisher, "city_record_online");
    assert.deepEqual(crShard.shard.rows[0].facts.map((fact) => fact.id), ["mwbe-participation-goal", "submission-channel"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("warehouse refresh pins and verifies a prior document release including reviewed section text", async () => {
  await withTempDir("procurement-document-release-", async (rootDir) => {
    const siteDataDir = path.join(rootDir, "site/data");
    cpSync(PUBLIC_DATA, siteDataDir, { recursive: true });
    const store = createLocalObjectStore(path.join(rootDir, "r2"));
    const channel = "staging";
    const datasetId = "open-procurement-documents";
    await publishDatasetRelease({
      datasetId, store, channel, rootDir,
      paths: ["site/data/procurement_documents.json", "site/data/procurement_documents"],
    });
    const destination = path.join(rootDir, "hydrated");
    await hydrateActiveProcurementDocuments({ store, channel, destination });
    const hydrated = readProcurementDocumentPublication(destination);
    assert.equal(hydrated.shards[0].sectionText.sections.length, 13);
    const snapshot = await store.getJson("channels/staging.json");
    const route = snapshot.routes["data/procurement_documents/rfx-37728/sections/cover.json"];
    await store.put(route.object_key, Buffer.from("damaged"));
    await assert.rejects(hydrateActiveProcurementDocuments({
      store, channel, destination: path.join(rootDir, "damaged"),
    }), /release digest mismatch/);
  });
});

test("refresh publishes an approved scope extract and records an HTML 200 document as fetch-failed", async () => {
  const approved = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/procurement_document_work/approved-two-page.json"), "utf8"));
  const approvedText = approved.expect.text;
  const root = mkdtempSync(path.join(tmpdir(), "refresh-work-index-"));
  try {
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const summaryOut = path.join(root, "summary.json");
    cpSync(path.join(PUBLIC_DATA, "procurement_documents.json"), path.join(siteDataDir, "procurement_documents.json"));
    cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(siteDataDir, "procurement_documents"), { recursive: true });
    const originalParksBytes = readFileSync(path.join(PUBLIC_DATA, "procurement_documents/rfx-37728.json"));

    writeFileSync(listingsPath, JSON.stringify({
      notices: ["51001", "51002"].map((rfpId, index) => ({
        request_id: `2026125100${index + 1}`,
        notice_id: `notice:2026125100${index + 1}`,
        coverage: {
          documents_listed: {
            state: "available",
            data: { rfp_id: rfpId, basis: ["pin_equals_epin"] },
          },
        },
      })),
    }));
    writeFileSync(rfxDumpPath, `var public_rfx_data = ${JSON.stringify([
      ["51001", "051001", "Construction", "Construction Services", "85027B5101", "Public School 19 roof", "Department of Education", "Released", "12/01/2026", "01/15/2027 2:00:00 PM"],
      ["51002", "051002", "Construction", "Construction Services", "85027B5102", "HTML fallback package", "Department of Education", "Released", "12/01/2026", "01/16/2027 2:00:00 PM"],
    ])};\n`);

    let failApproved = false;
    const recoveredPdf = Buffer.from("%PDF-1.4\n% recovered package\n%%EOF\n");
    const htmlBody = Buffer.from("<!doctype html><html><body>HTML fallback for the scope section index</body></html>");
    const httpGet = async (url, request) => {
      if (failApproved && String(url).endsWith("/51001")) {
        return { ok: false, failure: { type: "http_error", status: 503, request_url: url } };
      }
      if (request.kind === "navigator" && String(url).endsWith("/51001")) {
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "text/html" }, bytes: Buffer.from(sampleNavigatorHtml("51001", "051001", "900100", "Request for Proposals.pdf")) };
      }
      if (request.kind === "navigator" && String(url).endsWith("/51002")) {
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "text/html" }, bytes: Buffer.from(sampleNavigatorHtml("51002", "051002", "900200", "Scope section")) };
      }
      if (request.kind === "document" && String(url).includes("documentId=900100")) {
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: MINIMAL_PDF };
      }
      if (request.kind === "document" && String(url).includes("documentId=900200")) {
        // One readable document in the second run, so that it is not a whole-run outage.
        return failApproved
          ? { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: recoveredPdf }
          : { ok: true, status: 200, finalUrl: url, headers: { get: () => "text/html" }, bytes: htmlBody };
      }
      return { ok: false, failure: { type: "http_error", status: 503, request_url: url } };
    };
    const extractor = async (bytes) => {
      assert.equal(Buffer.from(bytes).subarray(0, 5).toString("utf8"), "%PDF-");
      return {
        status: "ok",
        reason: null,
        method: "pdf_text_layer_per_page",
        pdf_library: "test-pdf 1.0",
        pages: recoveredPdf.equals(Buffer.from(bytes))
          ? [{ page_number: 1, text: "Bids must be submitted via PASSPort.", ocr_required: false, ocr_attempted: false }]
          : approved.pages,
      };
    };
    const first = await refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      httpGet,
      extractor,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-12T15:00:00.000Z",
    });
    assert.deepEqual(first.work, { eligible: 1, indexed: 1, abstained: 0, fetch_failed: 1 });
    assert.equal(first.failure_count, 1);
    assert.equal(first.failures[0].type, "html_response");
    const servedPath = path.join(siteDataDir, "procurement_documents/work.json");
    const served = JSON.parse(readFileSync(servedPath, "utf8"));
    assert.equal(served.schema, "cityscroll.procurement_document_work_index.v1");
    assert.equal(served.entries.length, 1);
    assert.equal(served.entries[0].text, approvedText);
    assert.equal(served.entries[0].page, 2);
    assert.equal(served.entries[0].rfp_id, "51001");
    assert.equal(served.entries[0].text_sha256, createHash("sha256").update(approvedText).digest("hex"));
    assert.equal(JSON.stringify(served).includes("jane.doe"), false);
    assert.equal(JSON.stringify(served).includes("555-0199"), false);
    assert.equal(JSON.stringify(served).includes("HTML fallback for the scope section index"), false);
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(originalParksBytes));
    const approvedShardBytes = readFileSync(path.join(siteDataDir, "procurement_documents/rfx-51001.json"));
    const publication = readProcurementDocumentPublication(siteDataDir);
    assert.equal(publication.manifest.work_index.path, "procurement_documents/work.json");
    assert.deepEqual(publication.manifest.coverage.work, first.work);

    failApproved = true;
    const second = await refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      httpGet,
      extractor,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-12T16:00:00.000Z",
    });
    assert.deepEqual(second.work, { eligible: 1, indexed: 1, abstained: 0, fetch_failed: 1 });
    const carried = JSON.parse(readFileSync(servedPath, "utf8"));
    assert.equal(carried.entries[0].text, approvedText);
    assert.equal(carried.entries[0].page, 2);
    assert.equal(carried.generated_at, "2026-12-12T16:00:00.000Z");
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-51001.json")).equals(approvedShardBytes));
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(originalParksBytes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a cited PDF estimate stays beside a published budget, and two notices share one capture", () => {
  const source = "https://example.test/scope.pdf";
  const passport = buildSubjectDigest({
    subject: {
      rfp_id: "38283",
      fields: {
        budget: {
          meaning: "solicitation_budget",
          origin: "published",
          raw: "2,000,000.00",
          amount_usd: 2000000,
          currency: "USD",
          source_ref: "https://example.org/38283#epv",
        },
      },
    },
    rows: [{
      document_id: "1",
      official_url: source,
      page_count: 1,
      facts: [],
      events: [],
      sections: [],
    }],
  });
  assert.equal(passport.estimated_value_usd, 2000000);
  assert.equal(passport.estimated_value_source_ref, "https://example.org/38283#epv");
  assert.equal(passport.packet_estimate, null);

  const city = buildSubjectDigest({
    subject: { rfp_id: "cr-20261299001" },
    rows: [{
      document_id: "2",
      page_count: 3,
      facts: [{
        id: "explicit-cost-estimate",
        pdf_page: 3,
        source_ref: `${source}#page=3`,
        value: { min_usd: 350000, max_usd: 500000 },
      }],
      events: [],
      sections: [],
    }],
  });
  assert.equal(city.estimated_value_usd, null);
  assert.equal(city.estimated_value_source_ref, null);
  assert.deepEqual(city.packet_estimate, {
    min_usd: 350000,
    max_usd: 500000,
    page: 3,
    source_ref: `${source}#page=3`,
  });

  const html = `<!doctype html><title>Example (0389120) - Lot : / Round : 1: PASSPort</title><table><tr><td><a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=100">Scope</a></td><td>RFx Document</td></tr></table>`;
  const notice = {
    pin: "85826X3891",
    short_title: "Shared construction package",
    start_date: "2026-11-27T00:00:00.000",
    due_date: "2026-12-20T14:00:00.000",
  };
  const row = {
    rfp_id: "38912",
    bpm_id: "389120",
    epin: notice.pin,
    procurement_name: notice.short_title,
    release_date: "11/27/2026",
    due_date: "12/20/2026 2:00:00 PM",
    status: "Released",
  };
  const listings = buildOpenNoticeDocumentListings({
    notices: [
      { ...notice, request_id: "20261127008" },
      { ...notice, request_id: "20261127011" },
    ],
    rfxRows: [row, { ...row, rfp_id: "38913", bpm_id: "389130", status: "Canceled" }],
    navigatorByRfpId: { 38912: html, 38913: html },
    asOf: "2026-12-16",
  });
  const selected = selectCorroboratedOpenTargets(listings);
  assert.deepEqual(selected.rfpIds, ["38912"]);
  assert.equal(selected.subjectsByNoticeId.size, 2);
  const root = mkdtempSync(path.join(tmpdir(), "shared-packet-"));
  try {
    const shard = {
      subject: { rfp_id: "38912" },
      rows: [{ document_id: "100", label: "Scope", facts: [], events: [], sections: [], page_count: 4 }],
    };
    const staged = stageMergedProcurementPublication({
      observedShards: new Map([["38912", shard]]),
      observedSubjects: selected.subjectsByNoticeId,
      publicationDir: path.join(root, "publication"),
      generatedAt: "2026-12-16T12:00:00.000Z",
    });
    assert.equal(staged.manifest.shards.length, 1);
    assert.equal(staged.manifest.shards[0].rfp_id, "38912");
    assert.equal(staged.manifest.subject_digests["notice:20261127008"].rfp_id, "38912");
    assert.equal(staged.manifest.subject_digests["notice:20261127011"].rfp_id, "38912");
    assert.equal(staged.manifest.subject_digests["notice:20261127008"].documents_read, 1);
    assert.equal(staged.manifest.subject_digests["notice:20261127011"].pages_read, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function sampleNavigatorHtmlDocs(displayedId, docs, round = "1") {
  const links = docs.map((doc) => (
    `<a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=${doc.id}">${doc.label}</a>`
  )).join("");
  return `<!doctype html><html><head><title>Sample (${displayedId}) - Lot : 1 / Round : ${round}: PASSPort</title></head><body>${links}</body></html>`;
}

function rfxDump(rows) {
  return `var public_rfx_data = ${JSON.stringify(rows)};\n`;
}

function pdfPages(text) {
  return {
    status: "ok",
    reason: null,
    method: "pdf_text_layer_per_page",
    pdf_library: "test-pdf 1.0",
    pages: [{
      page_number: 1,
      status: "ok",
      reason: null,
      text,
      ocr_required: false,
      ocr_attempted: false,
    }],
  };
}

test("refresh keeps a verified sibling when a later extraction times out on the same PDF bytes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-preserve-verified-"));
  try {
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const retryStagingDir = path.join(root, "staging-retry");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const summaryOut = path.join(root, "summary.json");
    cpSync(path.join(PUBLIC_DATA, "procurement_documents.json"), path.join(siteDataDir, "procurement_documents.json"));
    cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(siteDataDir, "procurement_documents"), { recursive: true });
    const pinnedParks = readFileSync(path.join(PUBLIC_DATA, "procurement_documents/rfx-37728.json"));
    const pinnedMeridian = readFileSync(path.join(PUBLIC_DATA, "procurement_documents/rfx-38439.json"));
    const docs = [
      { id: "910001", label: "Request for Proposals.pdf" },
      { id: "910002", label: "Price schedule.pdf" },
    ];
    const pdfById = {
      910001: Buffer.from("%PDF-1.4\n% verified scope packet\n%%EOF\n"),
      910002: Buffer.from("%PDF-1.4\n% verified schedule packet\n%%EOF\n"),
    };
    const hashA = createHash("sha256").update(pdfById[910001]).digest("hex");
    const scopeText = "SCOPE OF WORK\nThe contractor shall replace the roof membrane at the Queens garage, including flashing and drains. The M/WBE goal for this project is 30%.";
    const scheduleText = "The M/WBE goal for this project is 15%. Bids must be submitted via PASSPort.";
    writeFileSync(listingsPath, JSON.stringify({
      notices: [{
        request_id: "20261251011",
        notice_id: "notice:20261251011",
        coverage: {
          documents_listed: {
            state: "available",
            data: { rfp_id: "51011", basis: ["pin_equals_epin", "navigator_round_observed"] },
          },
        },
      }],
    }));
    writeFileSync(rfxDumpPath, rfxDump([
      ["51011", "051011", "Construction", "Construction Services", "85027B5111", "Queens garage roof", "Department of Education", "Released", "12/01/2026", "01/15/2027 2:00:00 PM"],
    ]));
    let round = "1";
    let timeoutHashes = new Set();
    const httpGet = async (url, request) => {
      if (request.kind === "navigator" && String(url).endsWith("/51011")) {
        return {
          ok: true,
          status: 200,
          finalUrl: url,
          headers: { get: () => "text/html" },
          bytes: Buffer.from(sampleNavigatorHtmlDocs("051011", docs, round)),
        };
      }
      const match = /documentId=(\d+)/.exec(String(url));
      const pdf = match ? pdfById[match[1]] : null;
      if (request.kind === "document" && pdf) {
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdf };
      }
      return { ok: false, failure: { type: "http_error", status: 503, request_url: url } };
    };
    const extractor = async (bytes, meta) => {
      const hash = meta?.sha256 || createHash("sha256").update(bytes).digest("hex");
      if (timeoutHashes.has(hash)) return { status: "error", reason: "timeout" };
      return pdfPages(hash === hashA ? scopeText : scheduleText);
    };
    const common = {
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      httpGet,
      extractor,
      pdfLibraryVersion: "test-pdf 1.0",
    };
    const first = await refreshOpenProcurementDocuments({ ...common, nowIso: () => "2026-12-13T12:00:00.000Z" });
    const shardPath = path.join(siteDataDir, "procurement_documents/rfx-51011.json");
    const firstPublication = readProcurementDocumentPublication(siteDataDir);
    const firstShard = firstPublication.shards.find((item) => item.entry.rfp_id === "51011").shard;
    assert.equal(firstShard.rows.length, 2);
    const firstScope = firstShard.rows.find((row) => row.document_id === "910001");
    const firstSchedule = firstShard.rows.find((row) => row.document_id === "910002");
    assert.equal(firstScope.sha256, hashA);
    assert.ok(firstScope.facts.some((fact) => fact.id === "mwbe-participation-goal"));
    const firstWork = JSON.parse(readFileSync(path.join(siteDataDir, "procurement_documents/work.json"), "utf8"));
    assert.equal(firstWork.entries.some((entry) => entry.document_id === "910001" && entry.text.includes("Queens garage")), true);

    timeoutHashes = new Set([hashA]);
    const second = await refreshOpenProcurementDocuments({
      ...common,
      stagingDir: retryStagingDir,
      nowIso: () => "2026-12-13T13:00:00.000Z",
    });
    const secondPublication = readProcurementDocumentPublication(siteDataDir);
    const secondShard = secondPublication.shards.find((item) => item.entry.rfp_id === "51011").shard;
    const secondScope = secondShard.rows.find((row) => row.document_id === "910001");
    const secondSchedule = secondShard.rows.find((row) => row.document_id === "910002");
    assert.equal(secondShard.rows.length, 2);
    assert.ok(secondScope);
    assert.ok(secondSchedule);
    assert.equal(secondScope.acquired_at, firstScope.acquired_at);
    assert.equal(secondScope.sha256, firstScope.sha256);
    assert.deepEqual(secondScope.extraction_key, firstScope.extraction_key);
    assert.ok(secondScope.facts.some((fact) => fact.id === "mwbe-participation-goal"));
    assert.equal(second.failure_count, 1);
    assert.equal(second.failures[0].type, "extract_failed");
    assert.equal(second.failures[0].reason, "timeout");
    assert.equal(second.retained_documents, 1);
    assert.equal(second.extraction_cache_misses, 1);
    assert.equal(second.fact_cache_misses, 1);
    assert.equal(JSON.stringify(second).includes(stagingDir), false);
    assert.equal(JSON.stringify(second).includes("/Users/"), false);
    assert.equal(readFileSync(shardPath, "utf8").includes(stagingDir), false);
    assert.equal(readFileSync(shardPath, "utf8").includes("/Users/"), false);
    const secondWork = JSON.parse(readFileSync(path.join(siteDataDir, "procurement_documents/work.json"), "utf8"));
    const scopeEntries = secondWork.entries.filter((entry) => entry.document_id === "910001");
    assert.equal(scopeEntries.length, 1);
    assert.equal(scopeEntries[0].text.includes("Queens garage"), true);
    assert.equal(secondWork.coverage.fetch_failed, 1);
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(pinnedParks));
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-38439.json")).equals(pinnedMeridian));
    assert.equal(secondPublication.manifest.subjects["notice:20261251011"].rfp_id, "51011");

    const third = await refreshOpenProcurementDocuments({
      ...common,
      stagingDir: retryStagingDir,
      nowIso: () => "2026-12-13T14:00:00.000Z",
    });
    const thirdPublication = readProcurementDocumentPublication(siteDataDir);
    const thirdShard = thirdPublication.shards.find((item) => item.entry.rfp_id === "51011").shard;
    assert.deepEqual(thirdShard.rows.map((row) => row.document_id), ["910001", "910002"]);
    assert.equal(thirdShard.rows.find((row) => row.document_id === "910001").acquired_at, firstScope.acquired_at);
    assert.equal(new Set(thirdShard.rows.map((row) => row.document_id)).size, 2);
    assert.equal(third.retained_documents, 1);
    assert.equal(third.extraction_cache_misses, 0);
    assert.equal(third.fact_cache_misses, 0);
    const thirdWork = JSON.parse(readFileSync(path.join(siteDataDir, "procurement_documents/work.json"), "utf8"));
    assert.equal(thirdWork.entries.filter((entry) => entry.document_id === "910001").length, 1);
    assert.equal(first.observed_shards, 1);
    assert.ok(firstSchedule.facts.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unchanged timeout keeps the shard bytes, and a changed or revised file does not", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-preserve-bytes-"));
  try {
    const siteDataDir = path.join(root, "site-data");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const summaryOut = path.join(root, "summary.json");
    cpSync(path.join(PUBLIC_DATA, "procurement_documents.json"), path.join(siteDataDir, "procurement_documents.json"));
    cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(siteDataDir, "procurement_documents"), { recursive: true });
    const pinned = readFileSync(path.join(PUBLIC_DATA, "procurement_documents/rfx-37728.json"));
    const docs = [
      { id: "920001", label: "Request for Proposals.pdf" },
      { id: "920002", label: "Addendum 1 notice" },
    ];
    const original = {
      920001: Buffer.from("%PDF-1.4\n% byte stable scope\n%%EOF\n"),
      920002: Buffer.from("%PDF-1.4\n% byte stable addendum\n%%EOF\n"),
    };
    const changedScope = Buffer.from("%PDF-1.4\n% revised scope bytes\n%%EOF\n");
    let files = original;
    let labels = docs;
    let round = "1";
    let timeoutAll = false;
    writeFileSync(listingsPath, JSON.stringify({
      notices: [{
        request_id: "20261252011",
        notice_id: "notice:20261252011",
        coverage: { documents_listed: { state: "available", data: { rfp_id: "52011", basis: ["pin_equals_epin"] } } },
      }],
    }));
    writeFileSync(rfxDumpPath, rfxDump([
      ["52011", "052011", "Construction", "Construction Services", "85027B5211", "Library roof", "Department of Education", "Released", "12/01/2026", "01/20/2027 2:00:00 PM"],
    ]));
    const refresh = (stagingName, now) => refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir: path.join(root, stagingName),
      summaryOut,
      rfxDumpPath,
      pauseMs: 0,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => now,
      httpGet: async (url, request) => {
        if (request.kind === "navigator") {
          return {
            ok: true,
            status: 200,
            finalUrl: url,
            headers: { get: () => "text/html" },
            bytes: Buffer.from(sampleNavigatorHtmlDocs("052011", labels, round)),
          };
        }
        const id = /documentId=(\d+)/.exec(String(url))?.[1];
        const pdf = files[id];
        if (!pdf) return { ok: false, failure: { type: "http_error", status: 503, request_url: url } };
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdf };
      },
      extractor: async (bytes) => {
        if (timeoutAll) return { status: "error", reason: "timeout" };
        const text = Buffer.from(bytes).equals(original[920002]) || Buffer.from(bytes).equals(files[920002])
          ? "The M/WBE goal for this project is 18%."
          : "SCOPE OF WORK\nThe contractor shall replace the library roof, including flashing. The M/WBE goal for this project is 22%.";
        return pdfPages(text);
      },
    });
    await refresh("staging-a", "2026-12-13T15:00:00.000Z");
    const shardPath = path.join(siteDataDir, "procurement_documents/rfx-52011.json");
    const verifiedBytes = readFileSync(shardPath);
    const verified = JSON.parse(verifiedBytes.toString("utf8"));
    assert.equal(verified.rows.length, 2);

    timeoutAll = true;
    const held = await refresh("staging-b", "2026-12-13T16:00:00.000Z");
    assert.equal(held.retained_documents, 2);
    assert.equal(held.failure_count, 2);
    assert.equal(held.extraction_cache_misses, 0);
    assert.equal(held.updated_shards, 0);
    assert.ok(readFileSync(shardPath).equals(verifiedBytes));
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(pinned));
    const heldPublication = readProcurementDocumentPublication(siteDataDir);
    assert.equal(heldPublication.shards.find((item) => item.entry.rfp_id === "52011").shard.rows.length, 2);

    files = { ...original, 920001: changedScope };
    const dropped = await refresh("staging-c", "2026-12-13T17:00:00.000Z");
    const droppedShard = readProcurementDocumentPublication(siteDataDir).shards.find((item) => item.entry.rfp_id === "52011").shard;
    assert.equal(droppedShard.rows.some((row) => row.document_id === "920001"), false);
    assert.equal(droppedShard.rows.some((row) => row.document_id === "920002"), true);
    assert.equal(dropped.retained_documents, 1);
    assert.equal(dropped.extraction_cache_misses, 0);
    assert.equal(droppedShard.rows[0].sha256, verified.rows.find((row) => row.document_id === "920002").sha256);

    labels = [docs[1], { id: "920003", label: "Addendum 2 notice" }];
    files = { 920002: original[920002], 920003: Buffer.from("%PDF-1.4\n% newer addendum\n%%EOF\n") };
    const superseded = await refresh("staging-d", "2026-12-13T18:00:00.000Z");
    const supersededShard = readProcurementDocumentPublication(siteDataDir).shards.find((item) => item.entry.rfp_id === "52011").shard;
    assert.equal(supersededShard.rows.some((row) => row.document_id === "920002"), false);
    assert.equal(superseded.retained_documents, 0);
    assert.equal(supersededShard.observation.verified_fetches, 2);

    timeoutAll = false;
    labels = docs;
    files = original;
    round = "1";
    await refresh("staging-e", "2026-12-13T19:00:00.000Z");
    timeoutAll = true;
    round = "2";
    const nextRound = await refresh("staging-f", "2026-12-13T20:00:00.000Z");
    const nextShard = readProcurementDocumentPublication(siteDataDir).shards.find((item) => item.entry.rfp_id === "52011").shard;
    assert.equal(nextShard.rows.length, 0);
    assert.equal(nextRound.retained_documents, 0);
    assert.equal(nextShard.observation.verified_fetches, 2);
    assert.equal(nextShard.subject.round_label, "2");
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(pinned));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("postponement outranks addendum and booklet, and the channel is the extracted value", () => {
  assert.ok(documentPrecedence({ label: "Postponement Notice No. 2" }).tier > documentPrecedence({ label: "Postponement Notice" }).tier
    || documentPrecedence({ label: "Postponement Notice No. 2" }).number > documentPrecedence({ label: "Postponement Notice" }).number);
  assert.ok(documentPrecedence({ label: "Postponement Notice" }).tier > documentPrecedence({ label: "Addendum No. 3" }).tier);
  assert.ok(documentPrecedence({ label: "Addendum No. 3" }).tier > documentPrecedence({ label: "Bid Booklet" }).tier);

  const booklet = "https://example.test/booklet.pdf";
  const notice = "https://example.test/postponement-2.pdf";
  const digest = buildSubjectDigest({
    subject: { rfp_id: "39838" },
    rows: [
      {
        document_id: "book",
        label: "Bid Booklet",
        official_url: booklet,
        page_count: 2,
        facts: [{
          id: "submission-channel",
          value: "Bids must be submitted on paper.",
          pdf_page: 1,
        }],
        events: [{ type: "bid_opening", local: "2026-11-20T10:00:00", pdf_page: 1 }],
        sections: [],
      },
      {
        document_id: "post-1",
        label: "Postponement Notice",
        official_url: "https://example.test/postponement-1.pdf",
        page_count: 1,
        facts: [],
        events: [{ type: "bid_opening", local: "2026-12-01T10:00:00", pdf_page: 1 }],
        sections: [],
      },
      {
        document_id: "post-2",
        label: "Postponement Notice No. 2",
        official_url: notice,
        page_count: 1,
        facts: [{
          id: "submission-channel",
          value: "Paper / Mail",
          pdf_page: 1,
        }, {
          id: "work-site",
          value: { boroughs: ["Brooklyn"], label: "Project location: work will be performed in Brooklyn." },
          pdf_page: 1,
          source_ref: `${notice}#page=1`,
        }],
        events: [{ type: "bid_opening", local: "2026-12-22T10:00:00", pdf_page: 1 }],
        sections: [],
      },
    ],
  });
  assert.equal(digest.bid_opening_local, "2026-12-22T10:00:00");
  assert.equal(digest.bid_opening_source_ref, `${notice}#page=1`);
  assert.deepEqual(digest.superseded_events.map((event) => event.local).sort(), ["2026-11-20T10:00:00", "2026-12-01T10:00:00"]);
  assert.ok(digest.superseded_events.every((event) => event.type === "bid_opening" && event.source_ref));
  assert.equal(digest.submission_channel, "Paper / Mail");
  assert.equal(digest.submission_channel_source_ref, `${notice}#page=1`);
  assert.deepEqual(digest.work_site_boroughs, ["Brooklyn"]);
  assert.equal(digest.work_site_source_ref, `${notice}#page=1`);
  assert.ok(Buffer.byteLength(JSON.stringify(digest)) < 4000);
});

test("in the solicitation digest document precedence decides, and OCR only loses a tie", () => {
  const booklet = "https://example.test/booklet.pdf";
  const addendum = "https://example.test/addendum-1.pdf";
  const ocr = { text_source: "ocr" };
  const estimate = (minUsd, url, extra = {}) => ({
    id: "explicit-cost-estimate", value: { min_usd: minUsd, max_usd: minUsd }, pdf_page: 1, source_ref: `${url}#page=1`, ...extra,
  });
  const doc = (id, label, url, channel, opening, extra = {}) => ({
    document_id: id, label, official_url: url, page_count: 1,
    facts: [{ id: "submission-channel", value: channel, pdf_page: 1, ...extra }],
    events: [{ type: "bid_opening", local: opening, pdf_page: 1, ...extra }],
    sections: [],
  });
  const digestOf = (...rows) => buildSubjectDigest({ subject: { rfp_id: "1" }, rows });

  // A scanned addendum that moves the bid date supersedes the typed booklet, as a typed addendum would.
  for (const extra of [{}, ocr]) {
    const digest = digestOf(
      doc("book", "Bid Booklet", booklet, "Paper / Mail", "2026-12-10T11:00:00"),
      doc("add-1", "Addendum No. 1", addendum, "PASSPort", "2026-12-27T11:00:00", extra),
    );
    assert.equal(digest.bid_opening_local, "2026-12-27T11:00:00");
    assert.equal(digest.bid_opening_source_ref, `${addendum}#page=1`);
    assert.deepEqual(digest.superseded_events.map((event) => event.local), ["2026-12-10T11:00:00"]);
    assert.equal(digest.submission_channel, "PASSPort");
  }

  // A scanned booklet never outranks a typed addendum.
  const typedAddendum = digestOf(
    doc("book", "Bid Booklet", booklet, "Paper / Mail", "2026-12-10T11:00:00", ocr),
    doc("add-1", "Addendum No. 1", addendum, "PASSPort", "2026-12-27T11:00:00"),
  );
  assert.equal(typedAddendum.bid_opening_local, "2026-12-27T11:00:00");

  // Equal precedence: the text layer wins whichever document is listed first.
  for (const rows of [
    [doc("a", "Spec Book A", booklet, "Paper / Mail", "2026-12-10T11:00:00", ocr), doc("b", "Spec Book B", addendum, "PASSPort", "2026-12-27T11:00:00")],
    [doc("b", "Spec Book B", addendum, "PASSPort", "2026-12-27T11:00:00"), doc("a", "Spec Book A", booklet, "Paper / Mail", "2026-12-10T11:00:00", ocr)],
  ]) {
    const digest = digestOf(...rows);
    assert.equal(digest.bid_opening_local, "2026-12-27T11:00:00");
    assert.equal(digest.submission_channel, "PASSPort");
  }

  const pair = (first, second) => digestOf(
    { document_id: "a", label: "Spec Book A", official_url: booklet, page_count: 1, facts: first, events: [], sections: [] },
    { document_id: "b", label: "Spec Book B", official_url: addendum, page_count: 1, facts: second, events: [], sections: [] },
  ).packet_estimate;
  // Two typed estimates of equal precedence contest each other; an OCR one does not contest a typed one.
  assert.equal(pair([estimate(100, booklet)], [estimate(900, addendum)]), null);
  assert.equal(pair([estimate(100, booklet)], [estimate(900, addendum, ocr)]).min_usd, 100);
  assert.equal(pair([estimate(900, booklet, ocr)], [estimate(100, addendum)]).min_usd, 100);
  assert.equal(pair([estimate(900, booklet, ocr)], [estimate(700, addendum, ocr)]), null);
  assert.equal(pair([], [estimate(900, addendum, ocr)]).min_usd, 900);
});

function scannedRefreshFixture(root) {
  const requestId = "20261299555";
  const docUrl = `https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=${requestId}&documentId=9955001`;
  const listingsPath = path.join(root, "listings.json");
  writeFileSync(listingsPath, JSON.stringify({
    notices: [availableNotice(requestId, {
      rfp_id: null,
      official_notice_url: `https://a856-cityrecord.nyc.gov/RequestDetail/${requestId}`,
      files: [{ document_id: "9955001", name: "GI-CONS-9 Spec Book", official_url: docUrl }],
    }, "city_record_online")],
  }));
  const stagingDir = path.join(root, "staging");
  const siteDataDir = path.join(root, "site-data");
  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
  const run = (options = {}) => refreshOpenProcurementDocuments({
    listingsPath,
    siteDataDir,
    stagingDir,
    summaryOut: path.join(root, "summary.json"),
    pauseMs: 0,
    httpGet: async (url) => ({ ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdfBytes }),
    // Same shape as the Python page extractor: flags live on the pages only.
    extractor: async () => ({
      status: "ok",
      reason: null,
      method: "pdf_text_layer_per_page",
      pdf_library: "test-pdf 1.0",
      pages: [1, 2, 3].map((page) => ({ page_number: page, text: "", ocr_required: true, ocr_attempted: false })),
    }),
    pdfLibraryVersion: "test-pdf 1.0",
    nowIso: () => "2026-12-16T15:00:00.000Z",
    ...options,
  });
  const row = () => readProcurementDocumentPublication(siteDataDir)
    .shards.find((item) => item.entry.rfp_id === `cr-${requestId}`).shard.rows[0];
  const cached = (name) => readdirSync(path.join(stagingDir, name))
    .map((file) => JSON.parse(readFileSync(path.join(stagingDir, name, file), "utf8")));
  return { run, row, cached, stagingDir, siteDataDir, listingsPath };
}

const scannedPageText = ({ pageNumber }) => `The M/WBE goal for this project is 30%. Scanned page ${pageNumber}.`;

test("a run with no PDF text library stops before any download", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-no-pdf-library-"));
  try {
    const { run } = scannedRefreshFixture(root);
    let downloads = 0;
    await assert.rejects(
      run({
        pdfLibraryVersion: "unavailable",
        httpGet: async () => {
          downloads += 1;
          throw new Error("no download expected");
        },
      }),
      /PDF text library is unavailable/,
    );
    assert.equal(downloads, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enabling OCR re-extracts a document that staging cached without OCR", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-cached-"));
  try {
    const { run, row } = scannedRefreshFixture(root);
    await run();
    assert.deepEqual(row().ocr_required_pages, [1, 2, 3]);

    const summary = await run({ enableOcr: true, ocrPageImpl: scannedPageText });
    assert.equal(summary.ocr_pages_run, 3);
    assert.deepEqual(row().ocr_required_pages, []);
    assert.equal(row().extraction_key.extractor, "test-pdf 1.0");
    assert.ok(row().facts.some((fact) => fact.id === "mwbe-participation-goal"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pending OCR pages are retried next run and a completed document is then a cache hit", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-pending-"));
  try {
    const { run, row, cached } = scannedRefreshFixture(root);
    let calls = 0;
    const first = await run({
      enableOcr: true,
      ocrPageImpl: (page) => {
        calls += 1;
        if (page.pageNumber === 1) return "Scanned cover page with no solicitation clause.";
        throw new Error("timeout");
      },
    });
    assert.equal(first.ocr_pages_run, 1);
    assert.equal(first.ocr_pages_failed, 2);
    assert.equal(first.ocr_pages_deferred, 0);
    assert.equal(first.ocr_documents_pending, 1);
    assert.deepEqual(row().ocr_required_pages, [2, 3]);
    assert.deepEqual(cached("extractions"), []);
    assert.deepEqual(cached("readings"), []);

    const second = await run({ enableOcr: true, ocrPageImpl: (page) => { calls += 1; return scannedPageText(page); } });
    assert.equal(second.extraction_cache_misses, 1);
    assert.equal(second.ocr_pages_run, 3);
    assert.equal(second.ocr_documents_pending, 0);
    assert.deepEqual(row().ocr_required_pages, []);
    // The reading is computed from the completed text, not the pending run's.
    assert.ok(row().facts.some((fact) => fact.id === "mwbe-participation-goal"));

    const before = calls;
    const third = await run({ enableOcr: true, ocrPageImpl: () => { calls += 1; return ""; } });
    assert.equal(third.extraction_cache_misses, 0);
    assert.equal(third.ocr_pages_run, 0);
    assert.equal(calls, before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("per-run OCR time budget and per-document page cap defer pages", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-budget-"));
  try {
    const { run } = scannedRefreshFixture(root);
    let clock = 0;
    const timed = await run({
      enableOcr: true,
      ocrRunSeconds: 1,
      ocrNowMs: () => clock,
      ocrPageImpl: (page) => { clock += 600; return scannedPageText(page); },
    });
    assert.equal(timed.ocr_pages_run, 2);
    assert.equal(timed.ocr_pages_deferred, 1);
    assert.equal(timed.ocr_documents_pending, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const capped = mkdtempSync(path.join(tmpdir(), "refresh-ocr-cap-"));
  try {
    const { run } = scannedRefreshFixture(capped);
    const summary = await run({ enableOcr: true, ocrMaxPages: 1, ocrPageImpl: scannedPageText });
    assert.equal(summary.ocr_pages_run, 1);
    assert.equal(summary.ocr_pages_deferred, 2);
  } finally {
    rmSync(capped, { recursive: true, force: true });
  }
});

test("work index reads the extraction that produced the row, not an older one for the same bytes", () => {
  const sha256 = "c".repeat(64);
  const key = (extractor) => ({ sha256, extractor, pdf_library: "p", ontology_version: "o", rules_version: "r" });
  const extraction = (extractor, page) => ({
    extraction_key: key(extractor),
    pages: [{ page_number: 1, content_hash: `sha256:${sha256}`, ...page }],
  });
  const index = buildProcurementWorkIndex({
    generatedAt: "2026-12-16T15:00:00.000Z",
    shards: [{
      subject: { rfp_id: "39001" },
      rows: [{
        document_id: "1",
        label: "Bid Booklet",
        sha256,
        page_count: 1,
        extraction_key: key("x+ocr"),
        sections: [{ id: "scope-specifications", label: "Scope", standing: "solicitation", pdf_pages: [1, 1] }],
      }],
    }],
    extractions: [
      extraction("x", { text: "", ocr_required: true }),
      {
        ...extraction("x+ocr", { text: "Scope of Work\nReplace the roof membrane and flashing.", ocr_required: false }),
        ocr_applied_pages: [1],
      },
    ],
  });
  assert.equal(index.index.entries.length, 1);
  assert.match(index.index.entries[0].text, /roof membrane/);
  assert.equal(index.index.entries[0].text_source, "ocr");
});

test("the staging directory variable relocates the caches and a second run reuses them", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-staging-env-"));
  const name = "CITYSCROLL_PROCUREMENT_DOCUMENTS_STAGING_DIR";
  const previous = process.env[name];
  try {
    const { run, row } = scannedRefreshFixture(root);
    const durable = path.join(root, "durable");
    process.env[name] = durable;
    let calls = 0;
    const options = {
      stagingDir: undefined,
      enableOcr: true,
      ocrPageImpl: (page) => { calls += 1; return scannedPageText(page); },
    };
    await run(options);
    assert.equal(calls, 3);
    assert.ok(readdirSync(path.join(durable, "extractions")).length);
    assert.ok(readdirSync(path.join(durable, "readings")).length);

    const second = await run(options);
    assert.equal(calls, 3);
    assert.equal(second.extraction_cache_misses, 0);
    assert.deepEqual(row().ocr_required_pages, []);

    // An explicit staging directory wins over the variable.
    await run({ ...options, stagingDir: path.join(root, "explicit") });
    assert.ok(readdirSync(path.join(root, "explicit", "extractions")).length);

    process.env[name] = "relative/staging";
    await assert.rejects(run(options), /CITYSCROLL_PROCUREMENT_DOCUMENTS_STAGING_DIR must be an absolute path/);
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

// One round with a booklet and an addendum that moves the bid opening.
function packetFixture(root, kind) {
  const requestId = "20261299777";
  const rfpId = kind === "city" ? `cr-${requestId}` : "53011";
  const docs = {
    booklet: { id: "530001", label: "Bid Booklet", bytes: Buffer.from("%PDF-1.4\n% booklet\n%%EOF\n"), text: "Bid Opening Date: December 10, 2026 Time: 11:00 AM." },
    addendum: { id: "530002", label: "Addendum No. 1", bytes: Buffer.from("%PDF-1.4\n% addendum\n%%EOF\n"), text: "Bid Opening Date: December 22, 2026 Time: 11:00 AM." },
  };
  const urlFor = (doc) => (kind === "city"
    ? `https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=${requestId}&documentId=${doc.id}`
    : `https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=${doc.id}`);
  const siteDataDir = path.join(root, "site-data");
  const listingsPath = path.join(root, "listings.json");
  const rfxDumpPath = path.join(root, "rfxData.js");
  writeFileSync(rfxDumpPath, rfxDump([
    ["53011", "053011", "Construction", "Construction Services", "85027B5311", "Garage roof", "Department of Education", "Released", "12/01/2026", "01/20/2027 2:00:00 PM"],
  ]));
  const run = ({ listed = [docs.booklet, docs.addendum], failing = {} } = {}) => {
    writeFileSync(listingsPath, JSON.stringify({
      notices: [kind === "city"
        ? availableNotice(requestId, {
          rfp_id: null,
          files: listed.map((doc) => ({ document_id: doc.id, name: doc.label, official_url: urlFor(doc) })),
        }, "city_record_online")
        : availableNotice(requestId, { rfp_id: rfpId, basis: ["pin_equals_epin"] })],
    }));
    return refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir: path.join(root, "staging"),
      summaryOut: path.join(root, "summary.json"),
      rfxDumpPath,
      pauseMs: 0,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-16T15:00:00.000Z",
      httpGet: async (url, request) => {
        const ok = (contentType, bytes) => ({ ok: true, status: 200, finalUrl: url, headers: { get: () => contentType }, bytes });
        if (request.kind === "navigator") return ok("text/html", Buffer.from(sampleNavigatorHtmlDocs("053011", listed)));
        const doc = Object.values(docs).find((item) => String(url).endsWith(`documentId=${item.id}`));
        return failing[doc.id]?.(url) ?? ok("application/pdf", doc.bytes);
      },
      extractor: async (bytes) => pdfPages(Object.values(docs).find((doc) => doc.bytes.equals(Buffer.from(bytes))).text),
    });
  };
  const shardBytes = () => readFileSync(path.join(siteDataDir, `procurement_documents/${kind === "city" ? rfpId : `rfx-${rfpId}`}.json`));
  const digest = () => readProcurementDocumentPublication(siteDataDir).manifest.subject_digests[`notice:${requestId}`];
  return { docs, run, shardBytes, digest };
}

const FETCH_FAILURES = {
  city: (url) => ({ ok: false, failure: { type: "http_error", status: null, reason: "network_error", request_url: url } }),
  passport: (url) => ({ ok: true, status: 200, finalUrl: url, headers: { get: () => "text/html" }, bytes: Buffer.from("<!doctype html><html><body>Try later</body></html>") }),
};

for (const kind of ["city", "passport"]) {
  test(`a failed download keeps the published shard, and a delisted document still leaves it (${kind})`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "refresh-keep-shard-"));
    try {
      const { docs, run, shardBytes, digest } = packetFixture(root, kind);
      const first = await run();
      assert.equal(digest().bid_opening_local, "2026-12-22T11:00:00");
      const published = shardBytes();

      const second = await run({ failing: { [docs.addendum.id]: FETCH_FAILURES[kind] } });
      assert.equal(digest().bid_opening_local, "2026-12-22T11:00:00");
      assert.ok(shardBytes().equals(published));
      assert.equal(first.shards_kept_after_fetch_failure, 0);
      assert.equal(second.shards_kept_after_fetch_failure, 1);
      assert.equal(second.shards_kept_after_ocr_regression, 0);
      assert.equal(second.failure_count, 1);

      // A file the source says is gone is not a reason to hold the solicitation back.
      const gone = await run({ failing: { [docs.addendum.id]: (url) => ({ ok: false, failure: { type: "http_error", status: 404, request_url: url } }) } });
      assert.equal(gone.shards_kept_after_fetch_failure, 0);
      assert.deepEqual(JSON.parse(shardBytes()).rows.map((row) => row.document_id), [docs.booklet.id]);
      await run();
      assert.equal(JSON.parse(shardBytes()).rows.length, JSON.parse(published).rows.length);
      assert.equal(digest().bid_opening_local, "2026-12-22T11:00:00");

      const third = await run({ listed: [docs.booklet] });
      assert.equal(third.shards_kept_after_fetch_failure, 0);
      assert.deepEqual(JSON.parse(shardBytes()).rows.map((row) => row.document_id), [docs.booklet.id]);
      assert.equal(digest().bid_opening_local, "2026-12-10T11:00:00");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("losing the OCR cache never republishes a document with more unread pages", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-regression-"));
  try {
    const { run, row, stagingDir } = scannedRefreshFixture(root);
    await run({ enableOcr: true, ocrPageImpl: scannedPageText });
    const published = row();
    assert.deepEqual(published.ocr_required_pages, []);

    rmSync(stagingDir, { recursive: true });
    const second = await run({ enableOcr: true, ocrPageImpl: () => { throw new Error("timeout"); } });
    assert.deepEqual(row(), published);
    assert.equal(second.shards_kept_after_ocr_regression, 1);
    assert.equal(second.shards_kept_after_fetch_failure, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a published row names the pages read by OCR and the pages still pending", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-row-"));
  try {
    const { run, row } = scannedRefreshFixture(root);
    await run();
    assert.deepEqual(row().ocr_applied_pages, []);
    assert.deepEqual(row().ocr_pending_pages, []);
    assert.equal(row().reading_receipt.ocr_pages_selected, 0);

    await run({
      enableOcr: true,
      ocrPageImpl: (page) => {
        if (page.pageNumber === 2) throw new Error("timeout");
        return scannedPageText(page);
      },
    });
    assert.deepEqual(row().ocr_applied_pages, [1, 3]);
    assert.deepEqual(row().ocr_pending_pages, [2]);
    assert.deepEqual(row().ocr_required_pages, [2]);
    assert.equal(row().reading_receipt.ocr_pages_selected, 2);
    assert.ok(row().facts.every((fact) => fact.text_source === "ocr"));
    const summary = row().extractions.find((entry) => entry.extraction_key.extractor === row().extraction_key.extractor);
    assert.deepEqual(summary.ocr_applied_pages, [1, 3]);
    assert.deepEqual(summary.ocr_pending_pages, [2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a page that keeps failing is given up, reported, and stops holding its document open", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-given-up-"));
  try {
    const { run, row, cached } = scannedRefreshFixture(root);
    let calls = 0;
    const options = {
      enableOcr: true,
      ocrPageImpl: (page) => {
        calls += 1;
        if (page.pageNumber === 2) throw new Error("timeout");
        return scannedPageText(page);
      },
    };
    const runs = [await run(options), await run(options), await run(options)];
    assert.deepEqual(runs.map((summary) => summary.ocr_pages_given_up), [0, 0, 1]);
    assert.deepEqual(runs.map((summary) => summary.ocr_documents_pending), [1, 1, 0]);
    assert.deepEqual(row().ocr_required_pages, [2]);
    assert.deepEqual(row().ocr_pending_pages, []);
    assert.equal(cached("extractions").length, 1);
    const before = calls;
    await run(options);
    assert.equal(calls, before);

    const line = refreshSummaryLine(runs[2]);
    assert.match(line, /ocr_run=2 ocr_failed=1 ocr_deferred=0 ocr_given_up=1 ocr_documents_pending=0/);
    assert.equal(DEFAULT_OCR_RUN_SECONDS, 1200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function cacheFileIn(stagingDir, name) {
  return path.join(stagingDir, name, readdirSync(path.join(stagingDir, name))[0]);
}

test("extraction and reading caches are replaced by rename, never rewritten in place", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-atomic-cache-"));
  try {
    const { run, stagingDir } = scannedRefreshFixture(root);
    const options = { enableOcr: true, ocrPageImpl: scannedPageText };
    await run(options);
    const inode = (name) => statSync(cacheFileIn(stagingDir, name)).ino;
    const before = { extractions: inode("extractions"), readings: inode("readings") };
    await run(options);
    assert.notEqual(inode("readings"), before.readings);
    // A second run changes nothing in an extraction, so its file is left alone. Storing one again replaces it.
    assert.equal(inode("extractions"), before.extractions);
    const stored = JSON.parse(readFileSync(cacheFileIn(stagingDir, "extractions"), "utf8"));
    const { extractions } = openStagedExtractions({
      extractionDir: path.join(stagingDir, "extractions"), unfinishedDir: path.join(stagingDir, "extractions-unfinished"),
    });
    extractions.set(extractionKeyString(stored.extraction_key), stored);
    assert.notEqual(inode("extractions"), before.extractions);
    assert.deepEqual(JSON.parse(readFileSync(cacheFileIn(stagingDir, "extractions"), "utf8")), stored);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("truncated cache files are discarded, counted, and rebuilt", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-truncated-cache-"));
  try {
    const { run, row, cached, stagingDir } = scannedRefreshFixture(root);
    const options = { enableOcr: true, ocrPageImpl: scannedPageText };
    const names = ["extractions", "readings"];
    const first = await run(options);
    const published = row();

    for (const name of names) {
      const file = cacheFileIn(stagingDir, name);
      writeFileSync(file, "{");
    }
    const stray = path.join(stagingDir, "readings", "stray.json");
    writeFileSync(stray, "{");
    const repaired = await run(options);
    assert.equal(first.cache_files_discarded, 0);
    assert.equal(repaired.cache_files_discarded, 3);
    assert.equal(repaired.ocr_pages_run, 3);
    assert.equal(existsSync(stray), false);
    for (const name of names) assert.equal(cached(name).length, 1);
    assert.deepEqual(row().facts, published.facts);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run in which every download fails leaves the publication untouched", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-outage-"));
  try {
    const { run, siteDataDir } = scannedRefreshFixture(root);
    await run();
    const files = () => readdirSync(siteDataDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file, readFileSync(file, "utf8")]);
    const before = files();
    await assert.rejects(
      run({
        nowIso: () => "2026-12-17T15:00:00.000Z",
        httpGet: async (url) => ({ ok: false, failure: { type: "http_error", status: 503, request_url: url } }),
      }),
      /no solicitation document could be fetched/,
    );
    assert.deepEqual(files(), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bytes first listed under a skipped label are read by OCR once a readable label lists them", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-ocr-relabelled-"));
  try {
    const { run, row, cached, listingsPath } = scannedRefreshFixture(root);
    const listing = readFileSync(listingsPath, "utf8");
    writeFileSync(listingsPath, listing.replace("GI-CONS-9 Spec Book", "Site Photos"));
    const options = { enableOcr: true, ocrPageImpl: scannedPageText };
    const first = await run(options);
    assert.equal(first.ocr_pages_run, 0);
    assert.deepEqual(row().ocr_required_pages, [1, 2, 3]);
    assert.deepEqual(cached("extractions"), []);
    assert.deepEqual(cached("readings"), []);

    writeFileSync(listingsPath, listing.replace("GI-CONS-9 Spec Book", "Bid Booklet"));
    const second = await run(options);
    assert.equal(second.ocr_pages_run, 3);
    assert.ok(row().facts.some((fact) => fact.id === "mwbe-participation-goal"));

    // Both labels in one run: the skipped reading must not stand in for the booklet's.
    const both = mkdtempSync(path.join(root, "both-"));
    const fixture = scannedRefreshFixture(both);
    const payload = JSON.parse(readFileSync(fixture.listingsPath, "utf8"));
    const { data } = payload.notices[0].coverage.documents_listed;
    const [file] = data.files;
    data.files = [
      { ...file, document_id: "9955000", name: "Site Photos", official_url: file.official_url.replace("9955001", "9955000") },
      { ...file, name: "Bid Booklet" },
    ];
    writeFileSync(fixture.listingsPath, JSON.stringify(payload));
    const together = await fixture.run(options);
    assert.equal(together.ocr_pages_run, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Rows this refresh published before it read files through the document reader,
// captured from that code. Dates and timings are replaced. Use the current
// rules version in the expected provenance and cache keys.
const ROWS_BEFORE_READER = JSON.parse(
  readFileSync(path.join(ROOT, "test/fixtures/refresh_pdf_row_before_reader.json"), "utf8")
    .replaceAll("navigator_rfx_document_facts.v6", NAVIGATOR_DOCUMENT_FACTS_VERSION),
);
const VOLATILE = new Set(["acquired_at", "extracted_at", "requested_at", "retrieved_at", "latency_ms"]);
const withoutVolatile = (value) => JSON.parse(JSON.stringify(value, (key, item) => (VOLATILE.has(key) ? "<volatile>" : item)));

test("a PDF row read through the document reader equals the row published before it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-row-parity-"));
  try {
    const requestId = "20261299888";
    const listingsPath = path.join(root, "listings.json");
    writeFileSync(listingsPath, JSON.stringify({ notices: [availableNotice(requestId, {
      rfp_id: null,
      basis: [],
      files: [{ document_id: "9988001", name: "Bid Booklet", official_url: `https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=${requestId}&documentId=9988001` }],
    }, "city_record_online")] }));
    const scanned = { status: "extract_failed", reason: "empty_text_layer", text: "", ocr_required: true, ocr_attempted: false };
    const pages = [
      { page_number: 1, status: "ok", reason: null, text: "BID BOOKLET\nThe M/WBE goal for this project is 30%. Bids must be submitted via PASSPort.", ocr_required: false, ocr_attempted: false },
      { page_number: 2, status: "ok", reason: "image_attachment_with_header_only", text: "Attachment A", ocr_required: true, ocr_attempted: false },
      ...[3, 4, 5].map((page) => ({ page_number: page, ...scanned })),
    ];
    const ocrText = {
      2: "Bid Opening Date: December 22, 2026 Time: 11:00 AM.",
      3: "SCOPE OF WORK\nThe M/WBE goal for this project is 12%. The contractor shall replace the roof membrane and flashing.",
      5: "",
    };
    const siteDataDir = path.join(root, "site");
    const run = (options = {}) => refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir: path.join(root, "staging"),
      summaryOut: path.join(root, "summary.json"),
      pauseMs: 0,
      httpGet: async (url) => ({ ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: Buffer.from("%PDF-1.7\n% row parity\n%%EOF\n") }),
      extractor: async () => ({ status: "ok", reason: null, method: "pdf_text_layer_per_page", pdf_library: "test-pdf 1.0", pages }),
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-16T15:00:00.000Z",
      ...options,
    });
    const row = () => withoutVolatile(JSON.parse(readFileSync(path.join(siteDataDir, `procurement_documents/cr-${requestId}.json`), "utf8")).rows[0]);
    const expected = (name) => {
      const want = JSON.parse(JSON.stringify({ ...ROWS_BEFORE_READER[name], file_kind: "pdf", page_unit: "pages" })
        .replaceAll("seqra_document_page_extract.py.v1+selective_ocr.v2", "test-pdf 1.0")
        .replaceAll("seqra_document_page_extract.py.v1", "test-pdf 1.0"));
      // One read replaces the previous extraction. The historical row kept both.
      want.extractions = row().extractions;
      return want;
    };
    const ocr = {
      enableOcr: true,
      ocrPageImpl: ({ pageNumber }) => {
        if (pageNumber === 4) throw new Error("timeout");
        return ocrText[pageNumber];
      },
    };
    const counters = (summary) => Object.fromEntries(Object.entries(summary).filter(([key]) => key.startsWith("ocr_")));

    await run();
    assert.deepEqual(row(), expected("without_ocr"));
    const pending = await run(ocr);
    assert.deepEqual(row(), expected("ocr_page_pending"));
    assert.deepEqual(counters(pending), ROWS_BEFORE_READER.summaries.pending);
    await run(ocr);
    const givenUp = await run(ocr);
    assert.deepEqual(row(), expected("ocr_page_given_up"));
    assert.deepEqual(counters(givenUp), { ...ROWS_BEFORE_READER.summaries.given_up, ocr_pages_run: 3 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** One City Record notice whose files are `{ id, label, bytes, type, response? }`. */
function mixedPacket(root) {
  const requestId = "20261299666";
  const siteDataDir = path.join(root, "site-data");
  const listingsPath = path.join(root, "listings.json");
  const urlFor = (file) => `https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=${requestId}&documentId=${file.id}`;
  const run = (files, options = {}) => {
    writeFileSync(listingsPath, JSON.stringify({ notices: [availableNotice(requestId, {
      rfp_id: null,
      files: files.map((file) => ({ document_id: file.id, name: file.label, official_url: urlFor(file) })),
    }, "city_record_online")] }));
    return refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir: path.join(root, "staging"),
      summaryOut: path.join(root, "summary.json"),
      pauseMs: 0,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-16T15:00:00.000Z",
      httpGet: async (url) => {
        const file = files.find((item) => url === urlFor(item));
        return file.response?.(url) ?? { ok: true, status: 200, finalUrl: url, headers: { get: () => file.type ?? null }, bytes: file.bytes };
      },
      extractor: async () => pdfPages("The M/WBE goal for this project is 30%."),
      ...options,
    });
  };
  const publication = () => readProcurementDocumentPublication(siteDataDir);
  const shard = () => publication().shards[0].shard;
  const digest = () => publication().manifest.subject_digests[`notice:${requestId}`];
  return { run, shard, digest, publication };
}

const BOOKLET = { id: "660001", label: "Bid Booklet", type: "application/pdf", bytes: MINIMAL_PDF };
const BID_SHEET = {
  id: "660002",
  label: "Bid Sheet",
  type: XLSX_TYPE,
  // Prose that would match clause rules if cells were treated as text.
  bytes: textXlsx([
    { name: "Prices", rows: [["Item", "Price"], ["The M/WBE goal for this project is 12%.", "42"]] },
    { name: "Lookups", state: "hidden", rows: [["x"]] },
  ]),
};
const WORD_FILE = {
  id: "660003",
  label: "Special Conditions",
  type: DOCX_TYPE,
  bytes: textDocx(["SPECIAL CONDITIONS", "Bids must be submitted via PASSPort."]),
};

test("a booklet, a bid sheet and a Word file publish three rows, each in its own unit", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-mixed-packet-"));
  try {
    const { run, shard, digest, publication } = mixedPacket(root);
    const summary = await run([BOOKLET, BID_SHEET, WORD_FILE], { enableOcr: true, ocrPageImpl: () => { throw new Error("nothing to OCR"); } });
    assert.equal(summary.failure_count, 0);
    const [pdf, sheet, word] = shard().rows;
    assert.deepEqual([pdf, sheet, word].map((row) => [row.file_kind, row.page_unit, row.page_count]), [
      ["pdf", "pages", 1], ["spreadsheet", "sheets", 2], ["word", "document", 1],
    ]);
    assert.deepEqual(sheet.sheets, [
      { index: 1, name: "Prices", hidden: false, row_count: 2, column_count: 2, truncated: false },
      { index: 2, name: "Lookups", hidden: true, row_count: 1, column_count: 1, truncated: false },
    ]);
    assert.deepEqual([sheet.facts, sheet.events, sheet.sections, sheet.roles], [[], [], [], []]);
    assert.deepEqual(sheet.abstentions.map((item) => [item.id, item.reason, item.creates_task]), [
      ["spreadsheet-not-projected", "file is a spreadsheet; its cells were read and not interpreted", false],
    ]);
    assert.ok(!JSON.stringify(sheet).includes("M/WBE goal"), "cells stay out of the published row");
    assert.deepEqual(word.facts.map((fact) => [fact.id, fact.value, fact.pdf_page]), [["submission-channel", "PASSPort", 1]]);
    assert.equal("sheets" in word || "sheets" in pdf, false);
    // Each row names the tier that read the file. The PDF text library read neither of these.
    assert.equal(pdf.extraction_key.extractor, "test-pdf 1.0");
    assert.deepEqual([sheet, word].map((row) => [row.extraction_key.extractor, row.extraction_key.pdf_library, row.capture_receipt.pdf_library_version]), [
      ["xlsx_cells", null, null], ["docx_xml", null, null],
    ]);
    assert.deepEqual([sheet, word].map((row) => row.extractions.map((item) => item.extraction_key.extractor)), [["xlsx_cells"], ["docx_xml"]]);

    const read = digest();
    assert.deepEqual([read.documents_read, read.pages_read, read.sheets_read, read.facts_count], [3, 1, 2, 2]);
    assert.equal(read.mwbe_goal_pct, 30);
    const { coverage } = publication().manifest;
    assert.deepEqual([coverage.documents, coverage.pages], [3, 1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Word or spreadsheet reading cached under the PDF text library's name is read again under its own", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-office-extractor-"));
  try {
    const { run, shard } = mixedPacket(root);
    await run([BID_SHEET, WORD_FILE]);
    // Rewrite the cache as it was written before the tier was named.
    const extractionDir = path.join(root, "staging", "extractions");
    for (const name of readdirSync(extractionDir)) {
      const cached = JSON.parse(readFileSync(path.join(extractionDir, name), "utf8"));
      cached.extraction_key.extractor = "pdftotext 26.12.0";
      writeFileSync(path.join(extractionDir, name), JSON.stringify(cached));
    }
    const second = await run([BID_SHEET, WORD_FILE]);
    assert.equal(second.extraction_cache_misses, 2);
    assert.deepEqual(shard().rows.map((row) => [row.file_kind, row.extraction_key.extractor, row.extractions.map((item) => item.extraction_key.extractor)]), [
      ["spreadsheet", "xlsx_cells", ["xlsx_cells"]], ["word", "docx_xml", ["docx_xml"]],
    ]);
    const third = await run([BID_SHEET, WORD_FILE]);
    assert.equal(third.extraction_cache_misses, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reader naming another text layer for an office file still publishes and caches its own tier", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-office-other-tier-"));
  try {
    const { run, shard } = mixedPacket(root);
    const first = await run([BID_SHEET, WORD_FILE], { officeTextLayer: "some-other-reader 9" });
    assert.equal(first.extraction_cache_misses, 2);
    assert.deepEqual(shard().rows.map((row) => [row.file_kind, row.extraction_key.extractor, row.extractions.map((item) => item.extraction_key.extractor)]), [
      ["spreadsheet", "xlsx_cells", ["xlsx_cells"]], ["word", "docx_xml", ["docx_xml"]],
    ]);
    const second = await run([BID_SHEET, WORD_FILE], { officeTextLayer: "some-other-reader 9" });
    assert.equal(second.extraction_cache_misses, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a legacy Office file is a failure that says so and does not hold back the others", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-legacy-file-"));
  try {
    const { run, shard } = mixedPacket(root);
    const legacy = { id: "660004", label: "Price Form", bytes: Buffer.from("d0cf11e0a1b11ae100", "hex") };
    const other = { id: "660005", label: "Notes", bytes: Buffer.from("plain words") };
    const page = { id: "660006", label: "Page", type: "text/html", bytes: Buffer.from("<html><body>Try later</body></html>") };
    const summary = await run([BOOKLET, legacy, BID_SHEET, other, page]);
    assert.deepEqual(shard().rows.map((row) => row.document_id), [BOOKLET.id, BID_SHEET.id]);
    assert.deepEqual(shard().failures.map((item) => [item.document_id, item.type, item.file_kind]), [
      [legacy.id, "non_pdf_signature", "legacy_office_file"],
      [other.id, "non_pdf_signature", "unknown"],
      [page.id, "html_response", "html"],
    ]);
    assert.equal(summary.work.fetch_failed, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replacement spreadsheet is its own row, ranked above the one it replaces, and takes no PDF fact away", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-sheet-addendum-"));
  try {
    const { run, shard, digest } = mixedPacket(root);
    const revised = { ...BID_SHEET, id: "660007", label: "Addendum No. 1 Bid Sheet", bytes: textXlsx([{ name: "Prices", rows: [["Item", "43"]] }]) };
    await run([BOOKLET, BID_SHEET, revised]);
    const [, first, second] = shard().rows;
    assert.notEqual(first.sha256, second.sha256);
    assert.deepEqual([first, second].map(documentPrecedence), [{ tier: 1, number: 0 }, { tier: 2, number: 1 }]);
    assert.deepEqual([digest().mwbe_goal_pct, digest().addenda_count, digest().sheets_read], [30, 1, 3]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed spreadsheet download keeps the published shard until the file is back", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-sheet-failure-"));
  try {
    const { run, shard } = mixedPacket(root);
    await run([BOOKLET, BID_SHEET]);
    const published = shard();
    const kept = await run([BOOKLET, { ...BID_SHEET, response: FETCH_FAILURES.city }]);
    assert.equal(kept.shards_kept_after_fetch_failure, 1);
    assert.deepEqual(shard(), published);
    const changed = { ...BID_SHEET, bytes: textXlsx([{ name: "Prices", rows: [["Item", "44"]] }]) };
    const recovered = await run([BOOKLET, changed]);
    assert.equal(recovered.shards_kept_after_fetch_failure, 0);
    assert.deepEqual(shard().rows.map((row) => row.page_count), [1, 1]);
    assert.notEqual(shard().rows[1].sha256, published.rows[1].sha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the model step reads a Word file's text and never a spreadsheet's cells", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-tier2-kinds-"));
  try {
    const prompts = [];
    await mixedPacket(root).run([BID_SHEET, WORD_FILE], {
      tier2OllamaUrl: "http://127.0.0.1:9",
      tier2LeadsOut: path.join(root, "leads.json"),
      fetchImpl: async (_url, init) => {
        prompts.push(String(init?.body));
        return new Response(JSON.stringify({ message: { content: "{}" }, response: "{}" }));
      },
    });
    assert.ok(prompts.some((prompt) => prompt.includes("SPECIAL CONDITIONS")));
    assert.ok(prompts.every((prompt) => !prompt.includes("M/WBE goal for this project is 12%")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("digest page counts take old rows as PDFs and leave other units out", () => {
  const row = (extra) => ({ facts: [], events: [], sections: [], ...extra });
  const digest = buildSubjectDigest({ subject: { rfp_id: "1" }, rows: [
    row({ page_count: 7 }),
    row({ page_count: 3, file_kind: "pdf", page_unit: "pages" }),
    row({ page_count: 4, file_kind: "spreadsheet", page_unit: "sheets" }),
    row({ page_count: 1, file_kind: "word", page_unit: "document" }),
  ] });
  assert.deepEqual([digest.documents_read, digest.pages_read, digest.sheets_read], [4, 10, 4]);
});

test("the model pass writes accepted and rejected leads and leaves published rows unchanged", async () => {
  const quote = "The contractor shall pay liquidated damages of $100 per day for late completion of the work.";
  const pageText = `${"A".repeat(320)} ${quote} ${"B".repeat(320)}`;
  const rejectedQuote = "Prevailing wage under Labor Law section 220 is required for every worker on this job.";
  const modelBody = JSON.stringify({
    facts: [
      { id: "liquidated-damages", applicability: "informational", value: "$100 per day", pdf_page: 1, excerpt: quote },
      { id: "prevailing-wage", applicability: "required", value: "Labor Law 220", pdf_page: 1, excerpt: rejectedQuote },
    ],
    events: [],
  });
  const runOnce = async (root, model) => {
    const packet = mixedPacket(root);
    const summary = await packet.run([BOOKLET], model ? {
      tier2OllamaUrl: "http://127.0.0.1:9",
      tier2LeadsOut: path.join(root, "leads.json"),
      extractor: async () => pdfPages(pageText),
      fetchImpl: async () => new Response(JSON.stringify({ message: { content: modelBody } })),
    } : {
      extractor: async () => pdfPages(pageText),
    });
    return {
      summary,
      rows: JSON.parse(readFileSync(path.join(root, "site-data/procurement_documents/cr-20261299666.json"), "utf8")).rows,
    };
  };
  const offRoot = mkdtempSync(path.join(tmpdir(), "refresh-tier2-off-"));
  const onRoot = mkdtempSync(path.join(tmpdir(), "refresh-tier2-on-"));
  try {
    const off = await runOnce(offRoot, false);
    const on = await runOnce(onRoot, true);
    assert.deepEqual(withoutVolatile(on.rows), withoutVolatile(off.rows));
    assert.deepEqual(on.rows.map((row) => row.facts), off.rows.map((row) => row.facts));
    assert.deepEqual(on.rows.map((row) => row.events), off.rows.map((row) => row.events));
    assert.equal(on.summary.tier2_leads_accepted, 1);
    assert.equal(on.summary.tier2_leads_written, 2);
    assert.equal(on.summary.tier2_facts_added, undefined);
    assert.equal(on.summary.tier2_events_added, undefined);
    const leads = JSON.parse(readFileSync(path.join(onRoot, "leads.json"), "utf8"));
    assert.equal(leads.summary.documents_read, 1);
    assert.equal(leads.summary.model_calls, 1);
    assert.equal(leads.summary.candidates, 2);
    assert.equal(leads.summary.accepted, 1);
    assert.deepEqual(leads.summary.rejection_reasons, { excerpt_not_verbatim_on_page: 1 });
    assert.equal(leads.documents[0].notice_id, "notice:20261299666");
    assert.equal(leads.documents[0].label, "Bid Booklet");
    const accepted = leads.documents[0].candidates.find((item) => item.outcome === "accepted");
    const rejected = leads.documents[0].candidates.find((item) => item.outcome !== "accepted");
    assert.equal(accepted.kind, "fact");
    assert.equal(accepted.id, "liquidated-damages");
    assert.equal(accepted.proposed_value, "$100 per day");
    assert.equal(accepted.quote, quote);
    assert.ok(accepted.context.includes(quote));
    assert.ok(accepted.context.includes("A".repeat(40)));
    assert.ok(accepted.context.includes("B".repeat(40)));
    assert.ok(accepted.context.length <= quote.length + 600);
    assert.equal(rejected.outcome, "excerpt_not_verbatim_on_page");
    assert.equal(rejected.quote, rejectedQuote);
    assert.equal(rejected.context, undefined);
  } finally {
    rmSync(offRoot, { recursive: true, force: true });
    rmSync(onRoot, { recursive: true, force: true });
  }
});

test("--tier2-ollama-url without --tier2-leads-out exits non-zero", () => {
  const result = spawnSync(process.execPath, [
    path.join(ROOT, "tools/refresh_open_procurement_documents.mjs"),
    "--tier2-ollama-url",
    "http://127.0.0.1:9",
  ], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}\n${result.stdout}`, /--tier2-ollama-url requires --tier2-leads-out/);
});

test("publication rechecks model excerpts in a kept shard with the model disabled", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-recheck-kept-"));
  try {
    const { run } = packetFixture(root, "passport");
    await run();
    const siteDataDir = path.join(root, "site-data");
    const publication = readProcurementDocumentPublication(siteDataDir);
    const { entry, shard } = publication.shards[0];
    const row = shard.rows[0];
    const ruleEvents = [...row.events];
    const rejected = "A Pre-Bid meeting has been scheduled for the commodity listed above on 12/7/2026.";
    const accepted = "All questions must be submitted in the “Discussion with Buyer” forum in PASSPort.";
    const deadline = "Questions must be submitted through the Discussion Forum in PASSPort by close of business, Friday, November 6, 2026";
    const evidence = (excerpt) => ({
      pdf_page: 1, excerpt, excerpt_sha256: createHash("sha256").update(excerpt).digest("hex"),
    });
    row.facts.push(
      { id: "pre-bid-attendance", locator: "tier2_verified_pre-bid-attendance", applicability: "required", ...evidence(rejected) },
      { id: "questions-channel", locator: "tier2_verified_questions-channel", applicability: "required", ...evidence(accepted) },
    );
    row.events.push(
      { id: "questions-deadline-t2-p1", type: "questions_deadline", local: "2026-11-06T17:00:00", ...evidence(deadline) },
      { id: "site-visit-t2-p1", type: "site_visit", local: "2026-11-06T17:00:00", ...evidence(deadline) },
    );
    const bytes = Buffer.from(JSON.stringify(shard));
    writeFileSync(path.join(siteDataDir, entry.path), bytes);
    const manifestEntry = publication.manifest.shards[0];
    manifestEntry.bytes = bytes.length;
    manifestEntry.sha256 = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(siteDataDir, "procurement_documents.json"), JSON.stringify(publication.manifest));

    const stagedDir = path.join(root, "rechecked");
    stageMergedProcurementPublication({
      existingSiteDataDir: siteDataDir,
      publicationDir: stagedDir,
      generatedAt: "2026-12-23T15:00:00.000Z",
    });
    const retained = readProcurementDocumentPublication(stagedDir).shards[0].shard.rows[0];
    assert.deepEqual(retained.facts, row.facts.filter((fact) => fact.excerpt !== rejected));
    assert.deepEqual(retained.events, [...ruleEvents, { ...row.events.at(-2), local: "2026-11-06" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A listing with one corroborated City Record notice and one PDF. */
function oneCityRecordNotice(listingsPath, docUrl) {
  writeFileSync(listingsPath, JSON.stringify({
    notices: [{
      request_id: "20261299077",
      notice_id: "notice:20261299077",
      coverage: {
        documents_listed: {
          state: "available",
          source: { name: "city_record_online" },
          data: {
            binding: "corroborated",
            rfp_id: null,
            navigator_url: null,
            official_notice_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261299077",
            basis: ["city_record_request_page_observed", "city_record_attachment_request_id_matches"],
            files: [{
              document_id: "9944777", name: "Synthetic City Record Package", file_kind: "pdf", size_bytes: 1024,
              page_state: "measured", page_count: 1, official_url: docUrl,
            }],
          },
        },
      },
    }],
  }));
}

/**
 * Source of an external reader: the built-in reader with a fixed page, which an
 * injected extractor selects, so the call does not come back to this module.
 */
const externalReaderSource = ({ ocr = "null", ranOcr = 0 } = {}) => `
export { DOCUMENT_READER_CONTRACT } from ${JSON.stringify(path.join(ROOT, "warehouse/lib/document_reader_contract.mjs"))};
export const readerIdentity = { name: "outside-reader", version: "4" };
export const readerStatus = async () => ({ text_layer: "outside-text 9", ocr: ${ocr} });
export const requests = [];
export const allowed = [];
const PAGE = "The M/WBE goal for this project is 20%. Bids must be submitted via PASSPort.";
export async function readDocument(request) {
  requests.push(request);
  if (request.ocr.shouldContinue) allowed.push(request.ocr.shouldContinue());
  return {
    schema: "cityscroll.document_reading.v1",
    sha256: request.sha256,
    bytes: request.bytes.length,
    kind: "pdf", status: "ok", reason: null, page_count: 1,
    pages: [{ page_number: 1, text: PAGE, method: "text_layer", ocr_required: false, ocr_attempted: false, layout_text: PAGE }],
    sheets: [],
    ocr_applied_pages: [], ocr_pending_pages: [], ocr_given_up_pages: [], ocr_label_skipped: false,
    counts: { pages_text_layer: 1, pages_ocr: 0, pages_without_text: 0, pages_ocr_pending: 0, pages_ocr_failed: 0, sheets: 0 },
    reader: { text_layer: "outside-text 9", ocr: ${ocr} },
    layout_ends_with_form_feed: false,
    cache: { text_layer: "off", ocr_pages_reused: 0, ocr_pages_run: ${ranOcr}, files_discarded: 0 },
  };
}
`;

async function withExternalReader(source, run) {
  await withTempDir("refresh-external-reader-", async (root) => {
    const readerFile = path.join(root, "outside-reader.mjs");
    writeFileSync(readerFile, source);
    const siteDataDir = path.join(root, "site-data");
    cpSync(path.join(PUBLIC_DATA, "procurement_documents.json"), path.join(siteDataDir, "procurement_documents.json"));
    cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(siteDataDir, "procurement_documents"), { recursive: true });
    const docUrl = "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=20261299077&documentId=9944777";
    const listingsPath = path.join(root, "listings.json");
    oneCityRecordNotice(listingsPath, docUrl);
    const before = process.env.CITYSCROLL_DOCUMENT_READER;
    process.env.CITYSCROLL_DOCUMENT_READER = readerFile;
    try {
      await run({
        reader: await import(readerFile),
        siteDataDir,
        options: {
          listingsPath, siteDataDir, stagingDir: path.join(root, "staging"), summaryOut: path.join(root, "summary.json"), pauseMs: 0,
          httpGet: async (url) => ({ ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: MINIMAL_PDF }),
          nowIso: () => "2026-12-08T21:30:00.000Z",
        },
      });
    } finally {
      if (before === undefined) delete process.env.CITYSCROLL_DOCUMENT_READER;
      else process.env.CITYSCROLL_DOCUMENT_READER = before;
    }
  });
}

test("a configured external reader reads the bid documents and is named in the summary", async () => {
  await withExternalReader(externalReaderSource(), async ({ reader, siteDataDir, options }) => {
    const summary = await refreshOpenProcurementDocuments(options);
    assert.deepEqual(summary.document_reader, { name: "outside-reader", version: "4", source: "external" });
    assert.equal(reader.requests.length, 1);
    assert.deepEqual(Object.keys(reader.requests[0]).sort(), ["bytes", "cacheDir", "fileName", "label", "mediaType", "ocr", "sha256"]);
    assert.equal(reader.requests[0].ocr.mode, "off");
    const pub = readProcurementDocumentPublication(siteDataDir);
    const shard = pub.shards.find((item) => item.entry.rfp_id === "cr-20261299077");
    assert.deepEqual(shard.shard.rows[0].facts.map((fact) => fact.id), ["mwbe-participation-goal", "submission-channel"]);
    assert.match(JSON.stringify(shard.shard), /outside-text 9/);
  });
});

test("without a reader the refresh stops and names the variable", async () => {
  await withTempDir("refresh-no-reader-", async (root) => {
    const listingsPath = path.join(root, "listings.json");
    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    const siteDataDir = path.join(root, "site-data");
    cpSync(PUBLIC_DATA, siteDataDir, { recursive: true });
    const before = process.env.CITYSCROLL_DOCUMENT_READER;
    delete process.env.CITYSCROLL_DOCUMENT_READER;
    try {
      await assert.rejects(refreshOpenProcurementDocuments({
        listingsPath, siteDataDir, stagingDir: path.join(root, "staging"), summaryOut: path.join(root, "summary.json"),
      }), /CITYSCROLL_DOCUMENT_READER is not set/);
    } finally {
      if (before === undefined) delete process.env.CITYSCROLL_DOCUMENT_READER;
      else process.env.CITYSCROLL_DOCUMENT_READER = before;
    }
  });
});

test("OCR through an external reader needs that reader's OCR, and its read time counts against the allowance", async () => {
  await withExternalReader(externalReaderSource(), async ({ options }) => {
    await assert.rejects(
      refreshOpenProcurementDocuments({ ...options, enableOcr: true }),
      /OCR was asked for, but document reader outside-reader 4 cannot run it now/,
    );
  });
  await withExternalReader(externalReaderSource({ ocr: '"outside-ocr 2"', ranOcr: 1 }), async ({ reader, options }) => {
    // The clock moves 40 seconds each time it is read, and the allowance is 60 seconds.
    let now = 0;
    const summary = await refreshOpenProcurementDocuments({
      ...options, enableOcr: true, ocrRunSeconds: 60, ocrNowMs: () => (now += 40_000),
    });
    assert.equal(reader.requests[0].ocr.mode, "flagged");
    assert.equal(reader.requests[0].ocr.skipLowSignalLabels, true);
    // Asked 40 seconds into the read: still inside the allowance.
    assert.deepEqual(reader.allowed, [true]);
    assert.equal(summary.ocr_pages_run, 1);
    assert.equal(reader.requests[0].ocr.shouldContinue(), false);
  });
});

/** Rewrite one published shard in place, keeping the manifest's size and hash for it true. */
function rewritePublishedShard(siteDataDir, mutate) {
  const publication = readProcurementDocumentPublication(siteDataDir);
  const { entry, shard } = publication.shards[0];
  const changed = JSON.parse(JSON.stringify(shard));
  mutate(changed);
  const bytes = Buffer.from(JSON.stringify(changed));
  writeFileSync(path.join(siteDataDir, entry.path), bytes);
  const manifest = JSON.parse(JSON.stringify(publication.manifest));
  manifest.shards[0].bytes = bytes.length;
  manifest.shards[0].sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path.join(siteDataDir, "procurement_documents.json"), JSON.stringify(manifest));
}

/** As a row read under older rules would be: an earlier rules version, and no dates found. */
function readUnderOlderRules(shard) {
  for (const row of shard.rows) {
    row.extraction_key.rules_version = "navigator_rfx_document_facts.v4";
    row.events = [];
  }
}

/** A published City Record notice that has since left the open list. */
async function unlistedNoticeFixture(root) {
  const { docs, run } = packetFixture(root, "city");
  await run();
  const siteDataDir = path.join(root, "site-data");
  const stagingDir = path.join(root, "staging");
  const listingsPath = path.join(root, "listings.json");
  const rows = () => readProcurementDocumentPublication(siteDataDir).shards[0].shard.rows;
  const asFirstRead = rows();
  const downloads = [];
  const runUnlisted = ({ served = docs, ...options } = {}) => {
    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    return refreshOpenProcurementDocuments({
      listingsPath,
      siteDataDir,
      stagingDir,
      summaryOut: path.join(root, "summary.json"),
      pauseMs: 0,
      pdfLibraryVersion: "test-pdf 1.0",
      nowIso: () => "2026-12-20T15:00:00.000Z",
      httpGet: async (url) => {
        downloads.push(url);
        const doc = Object.values(served).find((item) => String(url).endsWith(`documentId=${item.id}`));
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: doc.bytes };
      },
      extractor: async (bytes) => pdfPages(Object.values(docs).find((doc) => doc.bytes.equals(Buffer.from(bytes))).text),
      ...options,
    });
  };
  const reading = (row) => [row.extraction_key.rules_version, row.events, row.facts, row.sections];
  return { docs, rows, asFirstRead, downloads, runUnlisted, reading, siteDataDir, stagingDir };
}

test("a notice that has left the open list is read again from cached page text when the rules change", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-cache-"));
  try {
    const { rows, asFirstRead, downloads, runUnlisted, reading, siteDataDir } = await unlistedNoticeFixture(root);
    assert.ok(asFirstRead.every((row) => row.events.length === 1), "each document states a bid opening");
    rewritePublishedShard(siteDataDir, readUnderOlderRules);
    assert.deepEqual(rows().map((row) => row.events.length), [0, 0]);

    const summary = await runUnlisted();
    assert.deepEqual(downloads, [], "the staging cache holds the page text, so nothing is downloaded");
    assert.deepEqual([summary.rows_reread_from_cache, summary.rows_reread_from_fetch, summary.rows_left_unread], [2, 0, 0]);
    assert.deepEqual(rows().map(reading), asFirstRead.map(reading));
    // The file was not acquired again, so the row keeps when and how it was.
    assert.deepEqual(rows().map((row) => [row.acquired_at, row.capture_receipt]), asFirstRead.map((row) => [row.acquired_at, row.capture_receipt]));
    assert.match(refreshSummaryLine(summary), /reread_cache=2 reread_fetch=0 left_unread=0/);

    const again = await runUnlisted();
    assert.deepEqual([again.rows_reread_from_cache, again.rows_reread_from_fetch, again.updated_shards], [0, 0, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refresh whose cached page text is larger than its memory still reads the rows that are due", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-cache-larger-than-memory-"));
  try {
    const { rows, asFirstRead, reading, siteDataDir, stagingDir } = await unlistedNoticeFixture(root);
    rewritePublishedShard(siteDataDir, readUnderOlderRules);
    // Text of 60 other files, 4 MB each: 240 MB beside the two files that are due, for a 128 MB heap.
    const extractionDir = path.join(stagingDir, "extractions");
    const [sample] = readdirSync(extractionDir).map((name) => JSON.parse(readFileSync(path.join(extractionDir, name), "utf8")));
    for (let index = 0; index < 60; index += 1) {
      const sha256 = createHash("sha256").update(`other file ${index}`).digest("hex");
      const key = { ...sample.extraction_key, sha256 };
      const pages = [{ ...sample.pages[0], text: String(index % 10).repeat(4_000_000) }];
      writeFileSync(
        path.join(extractionDir, `${sha256}--${createHash("sha256").update(JSON.stringify(key)).digest("hex")}.json`),
        JSON.stringify({ ...sample, extraction_key: key, pages }),
      );
    }
    const listingsPath = path.join(root, "listings.json");
    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));

    const summary = await new Promise((resolve, reject) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require("node:worker_threads");
        (async () => {
          const { refreshOpenProcurementDocuments } = await import(workerData.refresh);
          const { runWithDocumentReader } = await import(workerData.runner);
          const reader = await import(workerData.reader);
          parentPort.postMessage(await runWithDocumentReader(reader, () => reader.withStandIn({ textLayer: "test-pdf 1.0" },
            () => refreshOpenProcurementDocuments(workerData.options))));
        })();
      `, {
        eval: true,
        resourceLimits: { maxOldGenerationSizeMb: 128 },
        workerData: {
          refresh: new URL("../tools/refresh_open_procurement_documents.mjs", import.meta.url).href,
          runner: new URL("../warehouse/lib/document_reader.mjs", import.meta.url).href,
          reader: new URL("./helpers/document_reader_stand_in.mjs", import.meta.url).href,
          options: { listingsPath, siteDataDir, stagingDir, summaryOut: path.join(root, "summary.json"), pauseMs: 0, rereadFetchSeconds: 0 },
        },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`the refresh ended with exit code ${code} and no summary`)));
    });

    assert.deepEqual([summary.rows_reread_from_cache, summary.rows_left_unread], [2, 0]);
    assert.deepEqual(rows().map(reading), asFirstRead.map(reading));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("with no cached page text the file is fetched from its recorded address, and used only if its hash is the row's", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-fetch-"));
  try {
    const { docs, rows, asFirstRead, downloads, runUnlisted, reading, siteDataDir, stagingDir } = await unlistedNoticeFixture(root);
    const loseCacheAndAge = () => {
      rmSync(stagingDir, { recursive: true, force: true });
      rewritePublishedShard(siteDataDir, readUnderOlderRules);
      downloads.length = 0;
    };

    loseCacheAndAge();
    const held = await runUnlisted({ rereadFetchSeconds: 0 });
    assert.deepEqual(downloads, [], "no time is allowed for downloads");
    assert.deepEqual([held.rows_reread_from_fetch, held.rows_left_unread, held.rows_left_unread_reasons], [0, 2, { "rules_version:not_fetched": 2 }]);
    assert.deepEqual(rows().map((row) => row.extraction_key.rules_version), Array(2).fill("navigator_rfx_document_facts.v4"));

    const fetched = await runUnlisted();
    assert.equal(downloads.length, 2);
    assert.deepEqual([fetched.rows_reread_from_cache, fetched.rows_reread_from_fetch, fetched.rows_left_unread], [0, 2, 0]);
    assert.deepEqual(rows().map(reading), asFirstRead.map(reading));
    // The file was acquired again, and the row says when.
    assert.ok(rows().every((row, index) => row.acquired_at > asFirstRead[index].acquired_at));

    loseCacheAndAge();
    const replaced = { ...docs, booklet: { ...docs.booklet, bytes: Buffer.from("%PDF-1.4\n% a different booklet\n%%EOF\n") } };
    const changed = await runUnlisted({ served: replaced });
    assert.deepEqual([changed.rows_reread_from_fetch, changed.rows_left_unread, changed.rows_left_unread_reasons], [1, 1, { "rules_version:changed_at_source": 1 }]);
    const [booklet, addendum] = rows();
    // Different bytes are a different document; the published reading of the old one stands.
    assert.deepEqual([booklet.extraction_key.rules_version, booklet.events], ["navigator_rfx_document_facts.v4", []]);
    assert.equal(booklet.sha256, asFirstRead[0].sha256);
    assert.deepEqual(reading(addendum), reading(asFirstRead[1]));

    // The replaced file is asked for in three runs in all, and then left alone.
    for (const tries of [2, 3]) {
      downloads.length = 0;
      const again = await runUnlisted({ served: replaced });
      assert.deepEqual([downloads.length, again.rows_left_unread_reasons], [1, { "rules_version:changed_at_source": 1 }], `run ${tries}`);
    }
    downloads.length = 0;
    const givenUp = await runUnlisted({ served: replaced });
    assert.deepEqual([downloads.length, givenUp.rows_left_unread_reasons, givenUp.updated_shards], [0, { "rules_version:given_up": 1 }, 0]);

    // A reader update starts the failed-fetch count again for the same file and address.
    downloads.length = 0;
    const updatedReader = await runUnlisted({
      served: replaced,
      readerIdentity: { ...standInReader.readerIdentity, version: "2" },
    });
    assert.deepEqual([downloads.length, updatedReader.rows_left_unread_reasons], [1, { "rules_version:changed_at_source": 1 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a same-reader cached reading that leaves more pages unread is kept and not used, and the file is not fetched", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-cache-regression-"));
  try {
    const { rows, asFirstRead, downloads, runUnlisted, reading, siteDataDir, stagingDir } = await unlistedNoticeFixture(root);
    const extractionDir = path.join(stagingDir, "extractions");
    for (const name of readdirSync(extractionDir)) {
      const file = path.join(extractionDir, name);
      const cached = JSON.parse(readFileSync(file, "utf8"));
      if (cached.extraction_key?.sha256 !== asFirstRead[0].sha256) continue;
      cached.ocr_required_pages = [1, 2, 3];
      cached.ocr_given_up_pages = [1, 2, 3];
      writeFileSync(file, JSON.stringify(cached));
    }
    const cachedExtractions = () => readdirSync(extractionDir)
      .map((name) => JSON.parse(readFileSync(path.join(extractionDir, name), "utf8")))
      .filter((entry) => entry.extraction_key?.sha256 === asFirstRead[0].sha256);
    rewritePublishedShard(siteDataDir, (shard) => {
      readUnderOlderRules(shard);
      shard.rows[0].ocr_required_pages = [1, 2];
    });
    const before = rows()[0];
    const summary = await runUnlisted();
    assert.deepEqual(downloads, []);
    assert.deepEqual(rows()[0], before);
    assert.deepEqual([summary.rows_reread_from_cache, summary.rows_reread_from_fetch, summary.rows_left_unread], [1, 0, 1]);
    assert.deepEqual(summary.rows_left_unread_reasons, { "rules_version:ocr_regression": 1 });
    assert.deepEqual(cachedExtractions().map((entry) => entry.ocr_required_pages), [[1, 2, 3]], "the shared reading stays in the cache");

    // The next run still sees the same reader and rules, and leaves the row alone without downloading.
    downloads.length = 0;
    const again = await runUnlisted();
    assert.deepEqual(downloads, []);
    assert.deepEqual([again.rows_reread_from_cache, again.rows_reread_from_fetch, again.rows_left_unread_reasons], [0, 0, { "rules_version:ocr_regression": 1 }]);
    assert.deepEqual(rows()[0], before);
    assert.deepEqual(cachedExtractions().map((entry) => entry.ocr_required_pages), [[1, 2, 3]]);
    assert.deepEqual(reading(rows()[0]), reading(before));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an older cached reading that passes is used when the newest same-reader reading is a regression", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-older-cache-"));
  try {
    const { rows, asFirstRead, downloads, runUnlisted, siteDataDir, stagingDir } = await unlistedNoticeFixture(root);
    const extractionDir = path.join(stagingDir, "extractions");
    const sha = asFirstRead[0].sha256;
    const files = readdirSync(extractionDir)
      .map((name) => ({ name, path: path.join(extractionDir, name), entry: JSON.parse(readFileSync(path.join(extractionDir, name), "utf8")) }))
      .filter((item) => item.entry.extraction_key?.sha256 === sha);
    assert.equal(files.length, 1);
    const base = files[0].entry;
    const newest = {
      ...base,
      extracted_at: "2026-12-19T00:00:00.000Z",
      ocr_required_pages: [1, 2, 3],
      ocr_given_up_pages: [1, 2, 3],
    };
    const older = {
      ...base,
      extracted_at: "2026-12-18T00:00:00.000Z",
      ocr_required_pages: [1, 2],
      ocr_given_up_pages: [1, 2],
      extraction_key: { ...base.extraction_key, rules_version: "navigator_rfx_document_facts.v4" },
    };
    writeFileSync(files[0].path, JSON.stringify(newest));
    const olderKey = createHash("sha256").update(JSON.stringify(older.extraction_key)).digest("hex");
    writeFileSync(path.join(extractionDir, `${sha}--${olderKey}.json`), JSON.stringify(older));
    rewritePublishedShard(siteDataDir, (shard) => {
      readUnderOlderRules(shard);
      shard.rows[0].ocr_required_pages = [1, 2];
    });
    downloads.length = 0;
    const summary = await runUnlisted({ rereadFetchSeconds: 0 });
    assert.deepEqual(downloads, []);
    assert.deepEqual([summary.rows_reread_from_cache, summary.rows_reread_from_fetch, summary.rows_left_unread], [2, 0, 0]);
    assert.deepEqual([rows()[0].extraction_key.rules_version, rows()[0].ocr_required_pages], [NAVIGATOR_DOCUMENT_FACTS_VERSION, [1, 2]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a fresh re-read that leaves more pages unread keeps the published row, is cached as unfinished, and is not downloaded again", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-fresh-regression-"));
  try {
    const { docs, rows, asFirstRead, downloads, runUnlisted, siteDataDir, stagingDir } = await unlistedNoticeFixture(root);
    const extractionDir = path.join(stagingDir, "extractions");
    const unfinishedDir = path.join(stagingDir, "extractions-unfinished");
    const booklet = Object.values(docs).find((doc) => String(asFirstRead[0].document_id) === doc.id);
    for (const name of readdirSync(extractionDir)) {
      const file = path.join(extractionDir, name);
      const cached = JSON.parse(readFileSync(file, "utf8"));
      if (cached.extraction_key?.sha256 === asFirstRead[0].sha256) rmSync(file);
    }
    const cachedExtractions = () => {
      if (!existsSync(extractionDir)) return [];
      return readdirSync(extractionDir)
        .map((name) => JSON.parse(readFileSync(path.join(extractionDir, name), "utf8")))
        .filter((entry) => entry.extraction_key?.sha256 === asFirstRead[0].sha256);
    };
    const cachedUnfinished = () => {
      if (!existsSync(unfinishedDir)) return [];
      return readdirSync(unfinishedDir)
        .map((name) => JSON.parse(readFileSync(path.join(unfinishedDir, name), "utf8")))
        .filter((entry) => entry.extraction_key?.sha256 === asFirstRead[0].sha256);
    };
    rewritePublishedShard(siteDataDir, (shard) => {
      readUnderOlderRules(shard);
      shard.rows[0].ocr_required_pages = [1, 2];
    });
    const before = rows()[0];
    let freshCalls = 0;
    const regression = async (bytes) => {
      if (!Buffer.from(bytes).equals(booklet.bytes)) {
        const other = Object.values(docs).find((doc) => doc.bytes.equals(Buffer.from(bytes)));
        return pdfPages(other.text);
      }
      freshCalls += 1;
      return {
        status: "ok",
        reason: null,
        method: "pdf_text_layer_per_page",
        pdf_library: "test-pdf 1.0",
        pages: [1, 2, 3].map((page) => ({ page_number: page, text: "", ocr_required: true, ocr_attempted: false })),
      };
    };
    downloads.length = 0;
    const first = await runUnlisted({ extractor: regression });
    assert.deepEqual([downloads.length, freshCalls], [1, 1]);
    assert.deepEqual(rows()[0], before);
    assert.deepEqual([first.rows_reread_from_cache, first.rows_reread_from_fetch], [1, 0]);
    assert.deepEqual(first.rows_left_unread_reasons, { "rules_version:ocr_regression": 1 });
    assert.deepEqual(cachedExtractions(), []);
    assert.deepEqual(cachedUnfinished().map((entry) => entry.ocr_required_pages), [[1, 2, 3]]);

    for (const run of [2, 3]) {
      downloads.length = 0;
      const again = await runUnlisted({ extractor: regression });
      assert.deepEqual([downloads.length, freshCalls], [0, 1], `run ${run}`);
      assert.deepEqual(rows()[0], before);
      assert.deepEqual(again.rows_left_unread_reasons, { "rules_version:ocr_regression": 1 });
      assert.deepEqual(cachedUnfinished().map((entry) => entry.ocr_required_pages), [[1, 2, 3]]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pages still waiting for OCR are read after their notice has left the open list", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-ocr-"));
  try {
    const { run, row, listingsPath } = scannedRefreshFixture(root);
    await run({
      enableOcr: true,
      ocrPageImpl: (page) => {
        if (page.pageNumber === 1) return "Scanned cover page with no solicitation clause.";
        throw new Error("timeout");
      },
    });
    assert.deepEqual(row().ocr_pending_pages, [2, 3]);

    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    // A run that cannot run OCR would get the same pages back unread, so it leaves the file alone.
    const published = row();
    for (const withoutOcr of [{ enableOcr: false }, { enableOcr: true, ocrRunSeconds: 0, ocrPageImpl: scannedPageText }]) {
      const held = await run(withoutOcr);
      assert.deepEqual([held.rows_reread_from_fetch, held.rows_left_unread_reasons, held.updated_shards], [0, { "ocr_pending:ocr_not_run": 1 }, 0]);
      assert.deepEqual(row(), published);
    }

    const summary = await run({ enableOcr: true, ocrPageImpl: scannedPageText });
    assert.deepEqual([summary.targets_selected, summary.observed_shards, summary.rows_reread_from_fetch, summary.ocr_pages_run], [0, 0, 1, 3]);
    assert.match(refreshSummaryLine(summary), /^open procurement documents refresh: targets=0 observed=0 /);
    assert.deepEqual([row().ocr_pending_pages, row().ocr_required_pages], [[], []]);
    assert.ok(row().facts.some((fact) => fact.id === "mwbe-participation-goal" && fact.text_source === "ocr"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file with scanned pages still unread is read again from its last read when the rules change", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-unfinished-"));
  try {
    const { run, row, cached, siteDataDir, listingsPath } = scannedRefreshFixture(root);
    await run();
    assert.deepEqual(row().ocr_required_pages, [1, 2, 3]);
    // An observation must read the file again, so the read is kept apart from the reusable ones.
    assert.deepEqual([cached("extractions").length, cached("extractions-unfinished").length], [0, 1]);

    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    rewritePublishedShard(siteDataDir, readUnderOlderRules);
    const refuse = async () => { throw new Error("must not be fetched"); };
    const summary = await run({ httpGet: refuse });
    assert.deepEqual([summary.rows_reread_from_cache, summary.rows_reread_from_fetch, summary.rows_left_unread], [1, 0, 0]);
    assert.deepEqual([row().extraction_key.rules_version, row().ocr_required_pages], [NAVIGATOR_DOCUMENT_FACTS_VERSION, [1, 2, 3]]);

    // A last read that left more pages unread than the published row is not put in its place,
    // and the same reader is not asked to download the file again for another reading.
    rewritePublishedShard(siteDataDir, (shard) => {
      readUnderOlderRules(shard);
      shard.rows[0].ocr_required_pages = [3];
    });
    const held = await run({ rereadFetchSeconds: 0, httpGet: refuse });
    assert.deepEqual([held.rows_reread_from_cache, held.rows_left_unread_reasons], [0, { "rules_version:ocr_regression": 1 }]);
    assert.deepEqual(row().ocr_required_pages, [3]);

    // Another reader flags scanned pages its own way, so its count is not held against this one's.
    rewritePublishedShard(siteDataDir, (shard) => { shard.rows[0].extraction_key.extractor = "an earlier reader"; });
    const taken = await run({ rereadFetchSeconds: 0, httpGet: refuse });
    assert.deepEqual([taken.rows_reread_from_cache, taken.rows_left_unread], [1, 0]);
    assert.deepEqual([row().extraction_key.extractor, row().ocr_required_pages], ["test-pdf 1.0", [1, 2, 3]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a row whose OCR-applied pages are stale is not fetched when OCR cannot run", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-applied-ocr-"));
  try {
    const { run, row, siteDataDir, stagingDir, listingsPath } = scannedRefreshFixture(root);
    await run({ enableOcr: true, ocrPageImpl: scannedPageText });
    assert.deepEqual(row().ocr_applied_pages, [1, 2, 3]);
    rewritePublishedShard(siteDataDir, (shard) => {
      shard.rows[0].extraction_key.rules_version = "navigator_rfx_document_facts.v4";
      shard.rows[0].extraction_key.extractor = "an earlier reader";
      shard.rows[0].events = [];
    });
    rmSync(stagingDir, { recursive: true, force: true });
    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    const published = row();
    let downloads = 0;
    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const held = await run({
      httpGet: async (url) => {
        downloads += 1;
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdfBytes };
      },
    });
    assert.equal(downloads, 0);
    assert.deepEqual(row(), published);
    assert.deepEqual(
      [held.rows_reread_from_fetch, held.rows_reread_from_cache, held.rows_left_unread_reasons],
      [0, 0, { "rules_version:ocr_not_run": 1 }],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a re-read refused for losing an OCR-applied page is fetched again once OCR reads it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-applied-ocr-retry-"));
  try {
    const { run, row, siteDataDir, stagingDir, listingsPath } = scannedRefreshFixture(root);
    await run({ enableOcr: true, ocrPageImpl: scannedPageText });
    assert.deepEqual(row().ocr_applied_pages, [1, 2, 3]);
    rewritePublishedShard(siteDataDir, (shard) => {
      shard.rows[0].extraction_key.rules_version = "navigator_rfx_document_facts.v4";
      shard.rows[0].extraction_key.extractor = "an earlier reader";
      shard.rows[0].events = [];
    });
    rmSync(stagingDir, { recursive: true, force: true });
    writeFileSync(listingsPath, JSON.stringify({ notices: [] }));
    const published = row();
    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    let downloads = 0;
    const httpGet = async (url) => {
      downloads += 1;
      return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: pdfBytes };
    };
    const partial = await run({
      enableOcr: true,
      httpGet,
      ocrPageImpl: (page) => {
        if (page.pageNumber === 1) throw new Error("timeout");
        return scannedPageText(page);
      },
    });
    assert.equal(downloads, 1);
    assert.deepEqual(row(), published);
    assert.deepEqual(
      [partial.rows_reread_from_fetch, partial.rows_reread_from_cache, partial.rows_left_unread_reasons],
      [0, 0, { "rules_version:ocr_regression": 1 }],
    );

    const complete = await run({ enableOcr: true, ocrPageImpl: scannedPageText, httpGet });
    assert.equal(downloads, 2);
    assert.deepEqual([complete.rows_reread_from_fetch, complete.rows_left_unread], [1, 0]);
    assert.deepEqual([row().ocr_required_pages, row().ocr_applied_pages], [[], [1, 2, 3]]);
    assert.ok(row().facts.some((fact) => fact.id === "mwbe-participation-goal"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a row of a shard read again for stale rules keeps its work-index entry when the cache is gone", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-work-"));
  try {
    const requestId = "20261299882";
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const docs = [
      {
        id: "950001",
        label: "Scope booklet",
        bytes: Buffer.from("%PDF-1.4\n% stale scope\n%%EOF\n"),
        text: "SCOPE OF WORK\nThe contractor shall replace the roof membrane at the Queens garage, including flashing and drains.",
      },
      {
        id: "950002",
        label: "Scope booklet two",
        bytes: Buffer.from("%PDF-1.4\n% current scope\n%%EOF\n"),
        text: "SCOPE OF WORK\nThe contractor shall replace the boiler at the Bronx school, including piping and valves.",
      },
    ];
    writeFileSync(rfxDumpPath, rfxDump([
      ["53011", "053011", "Construction", "Construction Services", "85027B5311", "Garage roof", "Department of Education", "Released", "12/01/2026", "01/20/2027 2:00:00 PM"],
    ]));
    const urlFor = (doc) => `https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=${requestId}&documentId=${doc.id}`;
    const run = (listed) => {
      writeFileSync(listingsPath, JSON.stringify({
        notices: listed.length
          ? [availableNotice(requestId, {
            rfp_id: null,
            files: listed.map((doc) => ({ document_id: doc.id, name: doc.label, official_url: urlFor(doc) })),
          }, "city_record_online")]
          : [],
      }));
      return refreshOpenProcurementDocuments({
        listingsPath,
        siteDataDir,
        stagingDir,
        summaryOut: path.join(root, "summary.json"),
        rfxDumpPath,
        pauseMs: 0,
        pdfLibraryVersion: "test-pdf 1.0",
        nowIso: () => "2026-12-20T15:00:00.000Z",
        httpGet: async (url) => {
          const doc = docs.find((item) => String(url).endsWith(`documentId=${item.id}`));
          return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: doc.bytes };
        },
        extractor: async (bytes) => pdfPages(docs.find((item) => item.bytes.equals(Buffer.from(bytes))).text),
      });
    };
    const work = () => JSON.parse(readFileSync(path.join(siteDataDir, "procurement_documents/work.json"), "utf8"));
    await run(docs);
    const published = work();
    const staleEntry = published.entries.find((entry) => entry.document_id === docs[0].id);
    const currentEntry = published.entries.find((entry) => entry.document_id === docs[1].id);
    assert.ok(staleEntry && currentEntry, JSON.stringify(published));

    rewritePublishedShard(siteDataDir, (shard) => {
      const staleRow = shard.rows.find((row) => row.document_id === docs[0].id);
      staleRow.extraction_key.rules_version = "navigator_rfx_document_facts.v4";
      staleRow.events = [];
    });
    rmSync(stagingDir, { recursive: true, force: true });
    const summary = await run([]);
    assert.equal(summary.rows_reread_from_fetch, 1);
    assert.equal(summary.retained_documents, 0);
    assert.deepEqual(summary.retained, []);
    const after = work();
    assert.deepEqual(after.entries.find((entry) => entry.document_id === docs[1].id), currentEntry);
    assert.equal(after.abstentions.some((entry) => entry.document_id === docs[1].id), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a shared reading one row rejects stays for another row and its work-index entry", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-shared-"));
  try {
    const requestId = "20261299883";
    const siteDataDir = path.join(root, "site-data");
    const stagingDir = path.join(root, "staging");
    const listingsPath = path.join(root, "listings.json");
    const rfxDumpPath = path.join(root, "rfxData.js");
    const sharedBytes = Buffer.from("%PDF-1.4\n% shared scope\n%%EOF\n");
    const text = "SCOPE OF WORK\nThe contractor shall replace the roof membrane at the Queens garage, including flashing and drains.";
    const docs = [
      { id: "960001", label: "Scope booklet", bytes: sharedBytes, text },
      { id: "960002", label: "Scope booklet two", bytes: sharedBytes, text },
    ];
    writeFileSync(rfxDumpPath, rfxDump([
      ["53011", "053011", "Construction", "Construction Services", "85027B5311", "Garage roof", "Department of Education", "Released", "12/01/2026", "01/20/2027 2:00:00 PM"],
    ]));
    const urlFor = (doc) => `https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=${requestId}&documentId=${doc.id}`;
    let downloads = 0;
    const run = (listed, options = {}) => {
      writeFileSync(listingsPath, JSON.stringify({
        notices: listed.length
          ? [availableNotice(requestId, {
            rfp_id: null,
            files: listed.map((doc) => ({ document_id: doc.id, name: doc.label, official_url: urlFor(doc) })),
          }, "city_record_online")]
          : [],
      }));
      return refreshOpenProcurementDocuments({
        listingsPath,
        siteDataDir,
        stagingDir,
        summaryOut: path.join(root, "summary.json"),
        rfxDumpPath,
        pauseMs: 0,
        pdfLibraryVersion: "test-pdf 1.0",
        nowIso: () => "2026-12-20T15:00:00.000Z",
        httpGet: async (url) => {
          downloads += 1;
          return { ok: true, status: 200, finalUrl: url, headers: { get: () => "application/pdf" }, bytes: sharedBytes };
        },
        extractor: async () => pdfPages(text),
        ...options,
      });
    };
    const shard = () => readProcurementDocumentPublication(siteDataDir)
      .shards.find((item) => item.entry.rfp_id === `cr-${requestId}`).shard;
    const rows = () => shard().rows;
    const work = () => JSON.parse(readFileSync(path.join(siteDataDir, "procurement_documents/work.json"), "utf8"));
    await run(docs);
    assert.equal(rows().length, 2);
    assert.equal(rows()[0].sha256, rows()[1].sha256);
    const sharedSha = rows()[0].sha256;
    const extractionDir = path.join(stagingDir, "extractions");
    const cachedFile = readdirSync(extractionDir)
      .map((name) => path.join(extractionDir, name))
      .find((file) => JSON.parse(readFileSync(file, "utf8")).extraction_key?.sha256 === sharedSha);
    assert.ok(cachedFile);
    const cached = JSON.parse(readFileSync(cachedFile, "utf8"));
    const acceptedId = cached.extraction_receipt.document_id;
    const rejectedId = docs.find((doc) => doc.id !== acceptedId).id;
    const initialEntry = work().entries.find((entry) => entry.document_id === acceptedId);
    assert.ok(initialEntry, JSON.stringify(work()));

    cached.ocr_required_pages = [1, 2];
    cached.ocr_given_up_pages = [1, 2];
    writeFileSync(cachedFile, JSON.stringify(cached));
    rewritePublishedShard(siteDataDir, (changed) => {
      const accepted = changed.rows.find((row) => row.document_id === acceptedId);
      const rejected = changed.rows.find((row) => row.document_id === rejectedId);
      changed.rows = [accepted, rejected];
      readUnderOlderRules(changed);
      accepted.ocr_required_pages = [1, 2];
      rejected.ocr_required_pages = [1];
    });
    const rejectedBefore = JSON.stringify(rows().find((row) => row.document_id === rejectedId));
    downloads = 0;
    const summary = await run([], { rereadFetchSeconds: 0 });
    assert.equal(downloads, 0);
    assert.deepEqual([summary.rows_reread_from_cache, summary.rows_reread_from_fetch, summary.rows_left_unread], [1, 0, 1]);
    assert.deepEqual(summary.rows_left_unread_reasons, { "rules_version:ocr_regression": 1 });
    assert.equal(JSON.stringify(rows().find((row) => row.document_id === rejectedId)), rejectedBefore);
    const accepted = rows().find((row) => row.document_id === acceptedId);
    assert.deepEqual([accepted.extraction_key.rules_version, accepted.ocr_required_pages], [NAVIGATOR_DOCUMENT_FACTS_VERSION, [1, 2]]);
    const entry = work().entries.find((item) => item.document_id === acceptedId);
    assert.ok(entry, JSON.stringify(work()));
    assert.equal(entry.text, initialEntry.text);
    assert.equal(work().abstentions.some((item) => item.document_id === acceptedId), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the replay reads a release again from its files, then from the cache alone, and passes when both agree", async () => {
  const { replayProcurementDocumentReread } = await import("../tools/replay_procurement_document_reread.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-replay-"));
  try {
    const { docs, asFirstRead, siteDataDir } = await unlistedNoticeFixture(root);
    rewritePublishedShard(siteDataDir, readUnderOlderRules);
    const documentsDir = path.join(root, "documents");
    mkdirSync(documentsDir);
    for (const row of asFirstRead) {
      writeFileSync(path.join(documentsDir, row.sha256), Object.values(docs).find((doc) => String(row.document_id) === doc.id).bytes);
    }
    const replay = (options = {}) => runWithDocumentReader(standInReader, () => withStandIn({
      textLayer: "test-pdf 1.0",
      ocr: null,
      read: async (request) => readingFromExtractor(
        request,
        pdfPages(Object.values(docs).find((doc) => doc.bytes.equals(Buffer.from(request.bytes))).text),
        { textLayer: "test-pdf 1.0" },
      ),
    }, () => replayProcurementDocumentReread({ releaseDir: siteDataDir, documentsDir, ...options })));

    const receipt = await replay();
    assert.equal(receipt.verdict, "pass", JSON.stringify(receipt.checks));
    assert.deepEqual(
      [receipt.before.rows_below_current_rules, receipt.after_reading_files.rows_below_current_rules, receipt.after_reading_cache_only.rows_below_current_rules],
      [2, 0, 0],
    );
    assert.deepEqual([receipt.after_reading_files.run.rows_reread_from_fetch, receipt.after_reading_cache_only.run.rows_reread_from_cache], [2, 2]);
    assert.deepEqual([receipt.cache_against_files.rows_compared, receipt.cache_against_files.rows_differing], [2, 0]);
    assert.deepEqual([receipt.inputs.document_files, receipt.facts_and_events.added], [2, 2]);
    // The release it was given is left as it was.
    assert.deepEqual(readProcurementDocumentPublication(siteDataDir).shards[0].shard.rows.map((row) => row.events.length), [0, 0]);

    // A release whose files are not all supplied cannot pass.
    rmSync(path.join(documentsDir, asFirstRead[0].sha256));
    const short = await replay();
    assert.equal(short.verdict, "fail");
    assert.deepEqual([short.checks.every_needed_file_supplied, short.after_reading_files.rows_below_current_rules], [false, 1]);
    assert.equal(short.checks.rows_below_current_rules_are_only_reviewed_reference_rows, false);

    // A pending row left for any reason other than OCR not running fails the check.
    writeFileSync(path.join(documentsDir, "not-a-sha"), "");
    rewritePublishedShard(siteDataDir, (shard) => {
      for (const row of shard.rows) row.extraction_key.rules_version = NAVIGATOR_DOCUMENT_FACTS_VERSION;
      shard.rows[0].ocr_pending_pages = [1];
      shard.rows[0].sha256 = "not-a-sha";
    });
    const pending = await replay();
    assert.equal(pending.verdict, "fail");
    assert.equal(pending.checks.no_row_left_unread, false);
    assert.deepEqual(pending.after_reading_files.run.rows_left_unread_reasons, { "ocr_pending:no_recorded_hash": 1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the replay passes when a stale row with OCR-applied pages waits for OCR", async () => {
  const { replayProcurementDocumentReread } = await import("../tools/replay_procurement_document_reread.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-replay-ocr-"));
  try {
    const { docs, asFirstRead, siteDataDir } = await unlistedNoticeFixture(root);
    rewritePublishedShard(siteDataDir, (shard) => {
      readUnderOlderRules(shard);
      shard.rows[0].ocr_applied_pages = [1];
    });
    const documentsDir = path.join(root, "documents");
    mkdirSync(documentsDir);
    for (const row of asFirstRead) {
      writeFileSync(path.join(documentsDir, row.sha256), Object.values(docs).find((doc) => String(row.document_id) === doc.id).bytes);
    }
    const receipt = await runWithDocumentReader(standInReader, () => withStandIn({
      textLayer: "test-pdf 1.0",
      ocr: null,
      read: async (request) => readingFromExtractor(
        request,
        pdfPages(Object.values(docs).find((doc) => doc.bytes.equals(Buffer.from(request.bytes))).text),
        { textLayer: "test-pdf 1.0" },
      ),
    }, () => replayProcurementDocumentReread({ releaseDir: siteDataDir, documentsDir })));
    assert.equal(receipt.verdict, "pass", JSON.stringify(receipt.checks));
    assert.deepEqual(receipt.after_reading_files.run.rows_left_unread_reasons, { "rules_version:ocr_not_run": 1 });
    assert.equal(receipt.after_reading_files.rows_below_current_rules, 1);
    assert.equal(receipt.after_reading_files.run.rows_stale_waiting_for_ocr, 1);
    assert.equal(receipt.checks.no_row_left_unread, true);
    assert.equal(receipt.checks.rows_below_current_rules_are_only_reviewed_reference_rows, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the replay passes when reviewed reference rows are already at current rules", async () => {
  const { replayProcurementDocumentReread } = await import("../tools/replay_procurement_document_reread.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "refresh-reread-replay-reviewed-"));
  try {
    const { docs, asFirstRead, siteDataDir } = await unlistedNoticeFixture(root);
    const documentsDir = path.join(root, "documents");
    mkdirSync(documentsDir);
    for (const row of asFirstRead) {
      writeFileSync(path.join(documentsDir, row.sha256), Object.values(docs).find((doc) => String(row.document_id) === doc.id).bytes);
    }
    rewritePublishedShard(siteDataDir, (shard) => {
      delete shard.observation;
      for (const row of shard.rows) row.extraction_key.rules_version = NAVIGATOR_DOCUMENT_FACTS_VERSION;
    });
    const receipt = await runWithDocumentReader(standInReader, () => withStandIn({
      textLayer: "test-pdf 1.0",
      ocr: null,
      read: async (request) => readingFromExtractor(
        request,
        pdfPages(Object.values(docs).find((doc) => doc.bytes.equals(Buffer.from(request.bytes))).text),
        { textLayer: "test-pdf 1.0" },
      ),
    }, () => replayProcurementDocumentReread({ releaseDir: siteDataDir, documentsDir })));
    assert.equal(receipt.before.rows_below_current_rules, 0);
    assert.equal(receipt.checks.rows_below_current_rules_are_only_reviewed_reference_rows, true);
    assert.equal(receipt.verdict, "pass", JSON.stringify(receipt.checks));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reviewed reference shard, which no observation wrote, is not read again", async () => {
  const { rereadPublishedShard } = await import("../warehouse/lib/navigator_rfx_documents.mjs");
  const { shard } = readProcurementDocumentPublication(PUBLIC_DATA).shards.find((item) => item.entry.rfp_id === "37728");
  assert.equal(shard.observation, undefined);
  assert.notEqual(shard.rows[0].extraction_key.rules_version, NAVIGATOR_DOCUMENT_FACTS_VERSION);
  const result = await rereadPublishedShard({
    shard, state: { extractions: new Map() }, rulesVersion: NAVIGATOR_DOCUMENT_FACTS_VERSION,
    httpGet: () => { throw new Error("must not be fetched"); },
  });
  assert.equal(result.shard, shard);
  assert.deepEqual([result.reread, result.left], [[], []]);
});
