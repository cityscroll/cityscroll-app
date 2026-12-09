import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  LISTING_COVERAGE_SCHEMA,
  LISTING_SCHEMA,
  assertListingWithinBound,
  buildOpenNoticeDocumentListings,
} from "../tools/lib/open_notice_document_listing.mjs";
import {
  loadObservationCache,
  loadObservationsFromArtifact,
  loadPriorObservations,
  observeListedFiles,
} from "../tools/measure_open_notice_document_listings.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(ROOT, "tools", "measure_open_notice_document_listings.mjs");
const NAVIGATOR_FIXTURE = path.join(ROOT, "test", "fixtures", "open_notice_document_listing", "navigator-typed.html");

// One strictly bound open notice: the PIN equals the round's EPIN, the title,
// release day and due wall-clock time match, and the retained Navigator page
// shows the round with a displayed id equal to the round's bpm id.
const NOTICES_DOC = {
  generated_at: "2026-11-16T06:30:00.000Z",
  open_as_of: "2026-11-16",
  count: 1,
  notices: [
    {
      request_id: "20261015010",
      pin: "84627B0012",
      short_title: "Maintenance and Repair of Automated Logic WebCTRL and Carrier",
      start_date: "2026-10-21T00:00:00.000",
      due_date: "2026-11-09T14:00:00.000",
    },
  ],
};

const RFX_ROWS = [
  {
    rfp_id: "37728",
    bpm_id: "37402",
    epin: "84627B0012",
    procurement_name: "Maintenance and Repair of Automated Logic WebCTRL and Carrier",
    release_date: "10/21/2026",
    due_date: "11/9/2026 2:00:00 PM",
  },
];

function writeFixtures(root) {
  const notices = path.join(root, "notices.json");
  const rfx = path.join(root, "rfx.json");
  const navigatorDir = path.join(root, "navigator");
  mkdirSync(navigatorDir, { recursive: true });
  writeFileSync(notices, JSON.stringify(NOTICES_DOC));
  writeFileSync(rfx, JSON.stringify(RFX_ROWS));
  copyFileSync(NAVIGATOR_FIXTURE, path.join(navigatorDir, "37728.html"));
  return { notices, rfx, navigatorDir };
}

function runTool(args) {
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("offline fixture run publishes an artifact that validates against its schema", async () => {
  await withTempDir("open-notice-document-listing-offline", async (root) => {
    const { notices, rfx, navigatorDir } = writeFixtures(root);
    const out = path.join(root, "open_notice_document_listings.json");
    const summaryOut = path.join(root, "scratch", "summary.json");
    const result = runTool([
      "--notices", notices,
      "--rfx", rfx,
      "--navigator-dir", navigatorDir,
      "--out", out,
      "--summary-out", summaryOut,
    ]);
    assert.match(result.stdout, /^measured available 1 of 1/);

    const artifact = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(artifact.schema, LISTING_SCHEMA);
    assert.equal(artifact.schema, "cityscroll.open_notice_document_listings.v1");
    assert.equal(artifact.state, "measured");
    assert.equal(artifact.as_of, "2026-11-16");
    assert.equal(typeof artifact.observed_at, "string");
    assert.ok(Number.isFinite(Date.parse(artifact.observed_at)), "observed_at is the freshness vintage");
    assert.equal(artifact.open_notices, 1);
    assert.equal(artifact.available, 1);
    assert.equal(artifact.missing, 0);
    assert.equal(artifact.documents_listed_coverage.schema, LISTING_COVERAGE_SCHEMA);
    const record = artifact.notices[0].coverage.documents_listed;
    assert.equal(record.state, "available");
    assert.equal(record.data.file_count, 3);
    assert.equal(record.data.files.length, 3);
    // The offline run observes no file bodies: sizes and page counts stay unmeasured.
    for (const file of record.data.files) {
      assert.equal(file.size_state, "not_measured");
      assert.equal(file.page_state, "not_measured");
    }
    // The lib's own publication bound accepts the artifact the tool wrote.
    assert.ok(assertListingWithinBound(artifact) > 0);

    // The summary (counts, samples, fetch log) lands where --summary-out put it,
    // not beside the served artifact.
    assert.equal(existsSync(`${out}.summary.json`), false);
    const summary = JSON.parse(readFileSync(summaryOut, "utf8"));
    assert.equal(summary.schema, LISTING_SCHEMA);
    assert.equal(summary.state, "measured");
    assert.deepEqual(summary.fetch_log, []);
    assert.equal(summary.coverage.available, 1);
  });
});

test("without --summary-out the summary still lands beside the artifact", async () => {
  await withTempDir("open-notice-document-listing-default-summary", async (root) => {
    const { notices, rfx, navigatorDir } = writeFixtures(root);
    const out = path.join(root, "open_notice_document_listings.json");
    runTool(["--notices", notices, "--rfx", rfx, "--navigator-dir", navigatorDir, "--out", out]);
    const summary = JSON.parse(readFileSync(`${out}.summary.json`, "utf8"));
    assert.equal(summary.schema, LISTING_SCHEMA);
  });
});

test("observeListedFiles memoizes immutable document_ids via append-only cache and skips body GET on non-PDF with HEAD length", async () => {
  await withTempDir("open-notice-observation-cache", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = {
      notices: [
        {
          coverage: {
            documents_listed: {
              data: {
                files: [
                  { document_id: "1001", name: "rfp.pdf", official_url: "https://example.nyc/doc/1001" },
                  { document_id: "1002", name: "pricing.xlsx", official_url: "https://example.nyc/doc/1002" },
                  { document_id: "1003", name: "failed.pdf", official_url: "https://example.nyc/doc/1003" },
                ],
              },
            },
          },
        },
      ],
    };

    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      calls.push(`${method} ${url}`);
      if (url.endsWith("/1001")) {
        return new Response(method === "HEAD" ? null : Buffer.from("%PDF-1.7 sample"), {
          status: 200,
          headers: {
            "content-length": "15",
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="rfp.pdf"',
          },
        });
      }
      if (url.endsWith("/1002")) {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": "4096",
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": 'attachment; filename="pricing.xlsx"',
          },
        });
      }
      return new Response(null, { status: 503 });
    };

    const now1 = () => new Date("2026-11-28T12:00:00.000Z");
    const log1 = [];
    const stats1 = {};
    const obs1 = await observeListedFiles(artifact, log1, {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      pdfPageCountImpl: () => 14,
      now: now1,
      stats: stats1,
    });
    assert.equal(obs1["1001"].page_count, 14);
    assert.equal(obs1["1001"].size_bytes, 15);
    assert.equal(obs1["1002"].size_bytes, 4096);
    assert.equal(stats1.fetched, 3);
    assert.equal(stats1.reused, 0);
    assert.equal(stats1.skipped_body_non_pdf, 1);
    // 1001: HEAD + GET; 1002: HEAD only (xlsx with content-length); 1003: HEAD 503 only
    assert.deepEqual(calls, [
      "HEAD https://example.nyc/doc/1001",
      "GET https://example.nyc/doc/1001",
      "HEAD https://example.nyc/doc/1002",
      "HEAD https://example.nyc/doc/1003",
    ]);

    // Only complete 200 observations (1001 & 1002) were appended; failed 1003 was NOT cached.
    const cached = loadObservationCache(cachePath);
    assert.deepEqual([...cached.keys()].sort(), ["1001", "1002"]);

    // Second run: 1001 and 1002 are reused with ZERO network calls; only failed 1003 is retried.
    calls.length = 0;
    const stats2 = {};
    const obs2 = await observeListedFiles(artifact, [], {
      priorObservations: loadPriorObservations({ cachePath }),
      cachePath,
      pauseMs: 0,
      fetchImpl,
      pdfPageCountImpl: () => 14,
      now: () => new Date("2026-11-29T12:00:00.000Z"),
      stats: stats2,
    });
    assert.equal(stats2.reused, 2);
    assert.equal(stats2.fetched, 1);
    assert.equal(obs2["1001"].page_count, 14);
    assert.equal(obs2["1002"].size_bytes, 4096);
    assert.deepEqual(calls, ["HEAD https://example.nyc/doc/1003"]);

    // forceReobserve bypasses the cache completely.
    calls.length = 0;
    const stats3 = {};
    await observeListedFiles(artifact, [], {
      priorObservations: loadPriorObservations({ cachePath }),
      cachePath,
      forceReobserve: true,
      pauseMs: 0,
      fetchImpl,
      pdfPageCountImpl: () => 14,
      now: () => new Date("2026-11-29T12:00:00.000Z"),
      stats: stats3,
    });
    assert.equal(stats3.reused, 0);
    assert.equal(stats3.fetched, 3);
  });
});

test("loadObservationsFromArtifact seeds reusable observations directly from an existing published artifact", async () => {
  await withTempDir("open-notice-artifact-seed", async (root) => {
    const navigatorHtml = readFileSync(NAVIGATOR_FIXTURE, "utf8");
    const listed = buildOpenNoticeDocumentListings({
      notices: NOTICES_DOC.notices,
      rfxRows: RFX_ROWS,
      navigatorByRfpId: { 37728: navigatorHtml },
      asOf: NOTICES_DOC.open_as_of,
      observedAt: "2026-11-28T12:00:00.000Z",
    });
    const firstFile = listed.notices[0].coverage.documents_listed.data.files[0];
    const measured = buildOpenNoticeDocumentListings({
      notices: NOTICES_DOC.notices,
      rfxRows: RFX_ROWS,
      navigatorByRfpId: { 37728: navigatorHtml },
      fileObservations: {
        [firstFile.document_id]: {
          size_bytes: 54321,
          content_type: "application/pdf",
          filename: "spec.pdf",
          page_count: 22,
        },
      },
      asOf: NOTICES_DOC.open_as_of,
      observedAt: "2026-11-28T12:00:00.000Z",
    });
    const artifactPath = path.join(root, "open_notice_document_listings.json");
    writeFileSync(artifactPath, JSON.stringify(measured));

    const seeded = loadObservationsFromArtifact(artifactPath);
    assert.equal(seeded.size, 1, "only measured files are seeded, not unmeasured ones");
    const entry = seeded.get(firstFile.document_id);
    assert.equal(entry.size_bytes, 54321);
    assert.equal(entry.page_count, 22);
    assert.equal(entry.official_url, firstFile.official_url);

    // Re-running with seeded observations preserves exact output without hitting fetch for the seeded doc.
    const fetchedIds = [];
    const obs = await observeListedFiles(listed, [], {
      priorObservations: seeded,
      pauseMs: 0,
      now: () => new Date("2026-11-29T12:00:00.000Z"),
      fetchImpl: async (url) => {
        fetchedIds.push(url);
        return new Response(null, { status: 503 });
      },
    });
    assert.equal(obs[firstFile.document_id].size_bytes, 54321);
    assert.equal(obs[firstFile.document_id].page_count, 22);
    assert.equal(fetchedIds.includes(firstFile.official_url), false);
  });
});

test("observeListedFiles detects CROL 302 Visitor/LogIn redirect stubs and never records 185 bytes as measured", async () => {
  await withTempDir("open-notice-crol-login", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = {
      notices: [
        {
          coverage: {
            documents_listed: {
              data: {
                files: [
                  {
                    document_id: "44900",
                    name: "RFP 2886 - MWBE Utilization Plan Form",
                    official_url: "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=20261112002&requestStatus=Current&documentId=44900",
                  },
                ],
              },
            },
          },
        },
      ],
    };
    const fetchImpl = async () => new Response(null, {
      status: 302,
      headers: {
        location: "/Visitor/LogIn?ReturnUrl=%2FSearch%2FGetFile",
        "content-length": "185",
        "content-type": "text/html; charset=utf-8",
      },
    });
    const log = [];
    const obs = await observeListedFiles(artifact, log, {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      now: () => new Date("2026-12-09T19:00:00.000Z"),
    });
    assert.equal(obs["44900"].access_required, true);
    assert.equal(obs["44900"].size_bytes, null);
    const built = buildOpenNoticeDocumentListings({
      notices: [{ request_id: "20261112002", pin: "2886", short_title: "Temporary Security Staffing", start_date: "2026-11-18T00:00:00.000", due_date: "2026-12-18T17:00:00.000" }],
      rfxRows: [{ rfp_id: "999", bpm_id: "999", epin: "OTHER", procurement_name: "Other", release_date: "1/1/2026", due_date: "1/2/2026 10:00:00 AM" }],
      cityRecordByRequestId: {
        20261112002: `<a href="/Search/GetFile?sectionId=6&amp;requestId=20261112002&amp;requestStatus=Current&amp;documentId=44900">RFP 2886 - MWBE Utilization Plan Form</a>`,
      },
      fileObservations: obs,
      asOf: "2026-12-09",
    });
    const file = built.notices[0].coverage.documents_listed.data.files[0];
    assert.equal(file.size_bytes, null);
    assert.equal(file.size_state, "not_measured");
    assert.equal(file.page_state, "not_measured");
    assert.equal(file.access_state, "login_required");
    assert.equal(built.documents_listed_coverage.files_login_required, 1);
  });
});
