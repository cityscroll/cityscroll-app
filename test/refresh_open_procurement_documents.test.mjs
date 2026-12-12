import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLocalObjectStore, publishDatasetRelease } from "../tools/publish_data_release.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import { readProcurementDocumentPublication } from "../tools/publish_procurement_documents.mjs";
import {
  hydrateActiveProcurementDocuments,
  refreshOpenProcurementDocuments,
  selectCorroboratedOpenTargets,
} from "../tools/refresh_open_procurement_documents.mjs";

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
        return { ok: true, status: 200, finalUrl: url, headers: { get: () => "text/html" }, bytes: htmlBody };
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
        pages: approved.pages,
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
    assert.deepEqual(second.work, { eligible: 1, indexed: 1, abstained: 0, fetch_failed: 2 });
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
