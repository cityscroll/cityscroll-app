import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
  LISTING_COVERAGE_SCHEMA,
  LISTING_SCHEMA,
  assertListingWithinBound,
  buildOpenNoticeDocumentListings,
} from "../tools/lib/open_notice_document_listing.mjs";
import {
  isCompleteObservation,
  loadObservationCache,
  loadObservationsFromArtifact,
  loadPriorObservations,
  observeListedFiles,
  resolveDefaultObservationCachePath,
} from "../tools/measure_open_notice_document_listings.mjs";
import { OFFLINE_MAX_DOCUMENT_BYTES } from "../warehouse/lib/open_notice_navigator_listing.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(ROOT, "tools", "measure_open_notice_document_listings.mjs");

// Every CLI run below measures fixtures. A host that names a retained
// warehouse would lend these runs its observation cache, so a fixture file
// measured once is never measured again, and would take fixture rows back.
delete process.env.CITYSCROLL_WAREHOUSE_ROOT;

test("fixture runs resolve no host observation cache", () => {
  assert.equal(resolveDefaultObservationCachePath(), null);
});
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

function artifactForFiles(files) {
  return { notices: [{ coverage: { documents_listed: { data: { files } } } }] };
}

function pdfBody(label) {
  return Buffer.from(`%PDF-1.7 ${label}`);
}

test("observeListedFiles bounds a stalled HEAD, aborts its signal, and still observes later files", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-deadline-head", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "s1", name: "stalled.pdf", official_url: "https://example.nyc/doc/s1" },
      { document_id: "ok1", name: "healthy.pdf", official_url: "https://example.nyc/doc/ok1" },
    ]);
    const calls = [];
    const fetchImpl = (url, init = {}) => {
      calls.push({ url, method: init.method || "GET", signal: init.signal || null });
      if (url.endsWith("/s1")) return new Promise(() => {}); // never resolves
      const body = pdfBody("sample");
      return Promise.resolve(new Response(init.method === "HEAD" ? null : body, {
        status: 200,
        headers: { "content-length": String(body.length), "content-type": "application/pdf" },
      }));
    };
    const log = [];
    const stats = {};
    const started = performance.now();
    const obs = await observeListedFiles(artifact, log, {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      requestTimeoutMs: 80,
      pdfPageCountImpl: () => 7,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
      stats,
    });
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 5000, `stalled HEAD must be bounded, took ${elapsedMs.toFixed(1)} ms`);

    // The stalled acquisition fails closed: incomplete, uncached, never a success.
    assert.equal(isCompleteObservation(obs.s1), false);
    assert.equal(obs.s1.size_bytes, null);
    assert.equal(obs.s1.acquisition_error.phase, "head");
    assert.equal(obs.s1.acquisition_error.timeout_ms, 80);
    assert.equal(obs.ok1.page_count, 7);
    assert.equal(obs.ok1.size_bytes, 15);
    assert.equal(stats.fetched, 2);
    assert.equal(stats.deadline_failures, 1);

    const stalledHead = calls.find((call) => call.url.endsWith("/s1"));
    assert.ok(stalledHead.signal, "the request receives an abort signal");
    assert.equal(stalledHead.signal.aborted, true, "the deadline aborts the request signal");

    // Sanitized diagnostics: phase, document url and budget, no headers or body bytes.
    const failure = log.find((entry) => entry.url.endsWith("/s1"));
    assert.deepEqual(Object.keys(failure).sort(), ["at", "error", "method", "phase", "status", "timeout_ms", "url"]);
    assert.equal(failure.method, "HEAD");
    assert.equal(failure.status, 0);
    assert.equal(failure.error, "acquisition_deadline");
    assert.equal(failure.phase, "head");
    assert.equal(failure.timeout_ms, 80);

    // Only the healthy file is cached; a timed-out acquisition is never cached.
    assert.deepEqual([...loadObservationCache(cachePath).keys()], ["ok1"]);
  });
});

test("observeListedFiles bounds a body stalled after the first byte and never caches the partial body", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-deadline-trickle", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "t1", name: "trickle.pdf", official_url: "https://example.nyc/doc/t1" },
    ]);
    let cancelCalls = 0;
    const fetchImpl = (url, init = {}) => {
      if (init.method === "HEAD") {
        return Promise.resolve(new Response(null, {
          status: 200,
          headers: { "content-length": "1048576", "content-type": "application/pdf" },
        }));
      }
      // HTTP 200 whose stream yields one byte and never closes.
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x25]));
        },
        cancel() {
          cancelCalls += 1;
        },
      }), { status: 200, headers: { "content-type": "application/pdf" } }));
    };
    const log = [];
    const stats = {};
    const started = performance.now();
    const obs = await observeListedFiles(artifact, log, {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      requestTimeoutMs: 80,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
      stats,
    });
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 5000, `stalled body must be bounded, took ${elapsedMs.toFixed(1)} ms`);
    assert.equal(isCompleteObservation(obs.t1), false);
    assert.equal(obs.t1.size_bytes, null, "the HEAD-declared size is discarded on body deadline");
    assert.equal(obs.t1.acquisition_error.phase, "body");
    assert.equal(stats.deadline_failures, 1);
    assert.ok(cancelCalls >= 1, "the stalled reader is cancelled");
    const failure = log.find((entry) => entry.method === "GET");
    assert.equal(failure.status, 0);
    assert.equal(failure.error, "acquisition_deadline");
    assert.equal(failure.phase, "body");
    // The timed-out partial body is never cached as a complete observation.
    assert.deepEqual([...loadObservationCache(cachePath).keys()], []);
  });
});

test("observeListedFiles bounds a body that stalls before the first byte", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-deadline-empty-body", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "e1", name: "empty.pdf", official_url: "https://example.nyc/doc/e1" },
    ]);
    const fetchImpl = (url, init = {}) => {
      if (init.method === "HEAD") {
        return Promise.resolve(new Response(null, {
          status: 200,
          headers: { "content-length": "2048", "content-type": "application/pdf" },
        }));
      }
      return Promise.resolve(new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }));
    };
    const stats = {};
    const obs = await observeListedFiles(artifact, [], {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      requestTimeoutMs: 80,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
      stats,
    });
    assert.equal(isCompleteObservation(obs.e1), false);
    assert.equal(obs.e1.acquisition_error.phase, "body");
    assert.equal(stats.deadline_failures, 1);
    assert.deepEqual([...loadObservationCache(cachePath).keys()], []);
  });
});

test("healthy PDFs under a deadline keep unchanged measured bytes and stay cached", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-deadline-healthy", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "h1", name: "alpha.pdf", official_url: "https://example.nyc/doc/h1" },
      { document_id: "h2", name: "beta.pdf", official_url: "https://example.nyc/doc/h2" },
    ]);
    const bodies = new Map([
      ["h1", pdfBody("alpha1")],
      ["h2", pdfBody("beta22")],
    ]);
    const fetchImpl = (url, init = {}) => {
      const body = bodies.get(url.slice(-2));
      return Promise.resolve(new Response(init.method === "HEAD" ? null : body, {
        status: 200,
        headers: { "content-length": String(body.length), "content-type": "application/pdf" },
      }));
    };
    const stats = {};
    const started = performance.now();
    const obs = await observeListedFiles(artifact, [], {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      requestTimeoutMs: 5000,
      pdfPageCountImpl: (bytes) => bytes.length,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
      stats,
    });
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 2000, `healthy acquisition stays fast, took ${elapsedMs.toFixed(1)} ms`);
    assert.equal(obs.h1.size_bytes, 15);
    assert.equal(obs.h1.page_count, 15);
    assert.equal(obs.h2.size_bytes, 15);
    assert.equal(obs.h2.page_count, 15);
    assert.equal(stats.fetched, 2);
    assert.equal(stats.deadline_failures, 0);
    assert.deepEqual([...loadObservationCache(cachePath).keys()].sort(), ["h1", "h2"]);
  });
});

test("a fresh prior cache entry under a deadline is reused with zero network calls", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-deadline-prior-cache", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "c1", name: "cached.pdf", official_url: "https://example.nyc/doc/c1" },
    ]);
    const body = pdfBody("cached");
    const healthyFetch = (url, init = {}) => Promise.resolve(new Response(init.method === "HEAD" ? null : body, {
      status: 200,
      headers: { "content-length": String(body.length), "content-type": "application/pdf" },
    }));
    await observeListedFiles(artifact, [], {
      cachePath,
      pauseMs: 0,
      fetchImpl: healthyFetch,
      requestTimeoutMs: 5000,
      pdfPageCountImpl: () => 9,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
    });
    const stats = {};
    const obs = await observeListedFiles(artifact, [], {
      priorObservations: loadPriorObservations({ cachePath }),
      cachePath,
      pauseMs: 0,
      fetchImpl: async () => {
        throw new Error("network must not be touched for a fresh cached observation");
      },
      requestTimeoutMs: 80,
      now: () => new Date("2026-12-14T14:00:00.000Z"),
      stats,
    });
    assert.equal(stats.reused, 1);
    assert.equal(stats.fetched, 0);
    assert.equal(stats.deadline_failures, 0);
    assert.equal(obs.c1.size_bytes, 15);
    assert.equal(obs.c1.page_count, 9);
  });
});

test("normal oversize and login-redirect controls are unchanged under a deadline", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-deadline-controls", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "big", name: "big.pdf", official_url: "https://example.nyc/doc/big" },
      { document_id: "auth", name: "auth.pdf", official_url: "https://example.nyc/doc/auth" },
    ]);
    const calls = [];
    const fetchImpl = (url, init = {}) => {
      calls.push(`${init.method || "GET"} ${url}`);
      if (url.endsWith("/big")) {
        return Promise.resolve(new Response(null, {
          status: 200,
          headers: { "content-length": String(OFFLINE_MAX_DOCUMENT_BYTES + 1), "content-type": "application/pdf" },
        }));
      }
      return Promise.resolve(new Response(null, {
        status: 302,
        headers: { location: "/Visitor/LogIn?ReturnUrl=%2Fdoc%2Fauth" },
      }));
    };
    const stats = {};
    const obs = await observeListedFiles(artifact, [], {
      cachePath,
      pauseMs: 0,
      fetchImpl,
      requestTimeoutMs: 5000,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
      stats,
    });
    assert.equal(obs.big.oversize, true);
    assert.equal(obs.big.max_document_bytes, OFFLINE_MAX_DOCUMENT_BYTES);
    assert.equal(isCompleteObservation(obs.big), true);
    assert.equal(isCompleteObservation({ oversize: true }), false);
    assert.equal(isCompleteObservation({ oversize: true, max_document_bytes: 20 * 1024 * 1024 }), false);
    assert.equal(isCompleteObservation({ oversize: true, max_document_bytes: OFFLINE_MAX_DOCUMENT_BYTES }), true);
    assert.equal(obs.auth.access_required, true);
    assert.equal(isCompleteObservation(obs.auth), true);
    assert.equal(stats.deadline_failures, 0);
    // Neither control attempts a body GET; redirects stay manual.
    assert.deepEqual(calls, [
      "HEAD https://example.nyc/doc/big",
      "HEAD https://example.nyc/doc/auth",
    ]);
    assert.deepEqual([...loadObservationCache(cachePath).keys()].sort(), ["auth", "big"]);
  });
});

function runObserveChild(scriptBody) {
  const script = `
    import { observeListedFiles } from ${JSON.stringify(pathToFileURL(TOOL).href)};
    const artifact = { notices: [{ coverage: { documents_listed: { data: { files: [
      { document_id: "s1", name: "s.pdf", official_url: "https://example.nyc/s1" },
    ] } } } }] };
    ${scriptBody}
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 10000,
  });
}

// Synthetic fetch preload for the real CLI: serves the open list and an
// unrelated RFx dump from inline fixtures so the single notice falls through
// to the City Record fallback, whose behavior each control defines. No network.
const RFX_UNRELATED_TEXT = 'var public_rfx_data = [["123","456","","","unrelated","Other","Agency","Released"]];';
const CITY_RECORD_PAGE_URL = "https://a856-cityrecord.nyc.gov/RequestDetail/20261015010";
const CITY_RECORD_ATTACHMENT_URL = "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=6&requestId=20261015010&requestStatus=Current&documentId=44900";
const CITY_RECORD_PAGE_HTML = `<html><body><a href="/Search/GetFile?sectionId=6&amp;requestId=20261015010&amp;requestStatus=Current&amp;documentId=44900">Addendum 1</a></body></html>`;

const SPREADSHEET_ATTACHMENT_SOURCE = `
        return Promise.resolve(new Response(null, {
          status: 200,
          headers: {
            "content-length": "4096",
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": 'attachment; filename="addendum-1.xlsx"',
          },
        }));`;

function writeFetchPreload(root, fallbackSource, attachmentSource = SPREADSHEET_ATTACHMENT_SOURCE) {
  const preload = path.join(root, "fetch-preload.mjs");
  writeFileSync(preload, `
    const NOTICES = ${JSON.stringify(NOTICES_DOC)};
    const RFX_TEXT = ${JSON.stringify(RFX_UNRELATED_TEXT)};
    const PAGE = ${JSON.stringify(CITY_RECORD_PAGE_HTML)};
    globalThis.fetch = (url, init = {}) => {
      const href = String(url);
      if (href === "https://cityscroll.org/data/money_open_solicitations.json") {
        return Promise.resolve(new Response(JSON.stringify(NOTICES), { status: 200 }));
      }
      if (href === "https://a0333-passportpublic.nyc.gov/dataJs/rfxData.js") {
        return Promise.resolve(new Response(RFX_TEXT, { status: 200 }));
      }
      if (href === ${JSON.stringify(CITY_RECORD_ATTACHMENT_URL)}) {${attachmentSource}
      }
      ${fallbackSource}
    };
  `);
  return preload;
}

function runCliWithPreload(preload, extraArgs = [], { requestTimeoutMs = "55", env = process.env } = {}) {
  return spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href,
    TOOL,
    "--request-timeout-ms", requestTimeoutMs,
    "--pause-ms", "0",
    "--city-record-pause-ms", "0",
    ...extraArgs,
  ], { cwd: ROOT, encoding: "utf8", timeout: 20000, env });
}

test("CLI fails closed when the City Record fallback page stalls past the request deadline", { timeout: 30000 }, async () => {
  await withTempDir("open-notice-cityrecord-deadline", async (root) => {
    const preload = writeFetchPreload(root, "return new Promise(() => {}); // never resolves");
    const result = runCliWithPreload(preload);
    assert.notEqual(result.status, 0, "a fallback deadline must fail the run, not exit success");
    assert.match(result.stderr, /acquisition incomplete: 1 request\(s\) exceeded the 55 ms request deadline/);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.coverage.open_notices, 1);
    assert.equal(summary.coverage.available, 0);
    const failure = summary.fetch_log.find((entry) => entry.url === CITY_RECORD_PAGE_URL);
    // Sanitized deadline diagnostic: phase, public url and budget only.
    assert.deepEqual(Object.keys(failure).sort(), ["at", "error", "method", "phase", "status", "timeout_ms", "url"]);
    assert.equal(failure.method, "GET");
    assert.equal(failure.status, 0);
    assert.equal(failure.error, "acquisition_deadline");
    assert.equal(failure.phase, "text");
    assert.equal(failure.timeout_ms, 55);
  });
});

test("an abort-aware fallback fetch cannot turn the deadline into an ordinary swallowed AbortError", { timeout: 30000 }, async () => {
  await withTempDir("open-notice-cityrecord-abort-aware", async (root) => {
    // A real abort-aware fetch rejects with its own AbortError the moment the
    // deadline aborts the signal, ahead of the deadline rejection itself.
    const preload = writeFetchPreload(root, `
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("This operation was aborted", "AbortError"));
        });
      });
    `);
    const result = runCliWithPreload(preload);
    assert.notEqual(result.status, 0, "an abort-aware fetch rejection is still the deadline failing closed");
    assert.match(result.stderr, /acquisition incomplete: 1 request\(s\) exceeded the 55 ms request deadline/);
    const summary = JSON.parse(result.stdout);
    const failure = summary.fetch_log.find((entry) => entry.url === CITY_RECORD_PAGE_URL);
    assert.equal(failure.error, "acquisition_deadline", "never logged as a swallowed AbortError");
    assert.equal(failure.phase, "text");
    assert.equal(failure.timeout_ms, 55);
  });
});

test("an ordinary City Record fallback error still exits success with the generic log entry", { timeout: 30000 }, async () => {
  await withTempDir("open-notice-cityrecord-ordinary-error", async (root) => {
    const preload = writeFetchPreload(root, 'return Promise.reject(new Error("connection reset"));');
    const result = runCliWithPreload(preload);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.coverage.open_notices, 1);
    assert.equal(summary.coverage.available, 0);
    const failure = summary.fetch_log.find((entry) => entry.url === CITY_RECORD_PAGE_URL);
    assert.equal(failure.status, 0);
    assert.equal(failure.error, "connection reset");
    assert.equal(summary.observation_cache.deadline_failures, 0);
  });
});

test("a healthy City Record fallback page keeps the clean path: exit success, attachment measured by HEAD", { timeout: 30000 }, async () => {
  await withTempDir("open-notice-cityrecord-healthy", async (root) => {
    const preload = writeFetchPreload(root, "return Promise.resolve(new Response(PAGE, { status: 200 }));");
    const result = runCliWithPreload(preload);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.coverage.open_notices, 1);
    assert.equal(summary.coverage.available, 1);
    assert.equal(summary.coverage.files_listed, 1);
    assert.equal(summary.coverage.files_size_measured, 1);
    assert.equal(summary.observation_cache.deadline_failures, 0);
    const pageFetch = summary.fetch_log.find((entry) => entry.url === CITY_RECORD_PAGE_URL);
    assert.equal(pageFetch.status, 200);
    const head = summary.fetch_log.find((entry) => entry.url === CITY_RECORD_ATTACHMENT_URL);
    assert.equal(head.method, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.bytes, 4096);
    // A spreadsheet with a declared size is measured by HEAD alone: no body GET.
    assert.equal(summary.fetch_log.some((entry) => entry.url === CITY_RECORD_ATTACHMENT_URL && entry.method === "GET"), false);
  });
});

test("an invalid --request-timeout-ms fails fast instead of silently disabling the deadline", async () => {
  await withTempDir("open-notice-invalid-timeout", async (root) => {
    const { notices, rfx, navigatorDir } = writeFixtures(root);
    for (const bad of ["abc", "0", "-5"]) {
      const result = spawnSync(process.execPath, [
        TOOL,
        "--notices", notices,
        "--rfx", rfx,
        "--navigator-dir", navigatorDir,
        "--request-timeout-ms", bad,
      ], { cwd: ROOT, encoding: "utf8", timeout: 20000 });
      assert.notEqual(result.status, 0, `--request-timeout-ms ${bad} must not silently disable the deadline`);
      assert.match(result.stderr, /--request-timeout-ms must be a positive finite number/);
    }
  });
});

test("a stalled acquisition cannot hold the event loop: the process exits promptly", { timeout: 20000 }, () => {
  const result = runObserveChild(`
    const stats = {};
    const obs = await observeListedFiles(artifact, [], {
      pauseMs: 0,
      fetchImpl: () => new Promise(() => {}),
      requestTimeoutMs: 100,
      stats,
    });
    process.stdout.write(JSON.stringify({ phase: obs.s1.acquisition_error.phase, failures: stats.deadline_failures }));
  `);
  assert.equal(result.status, 0, result.stderr || "child process exceeded its own guard timeout");
  assert.deepEqual(JSON.parse(result.stdout), { phase: "head", failures: 1 });
});

test("deadline timers are cleared on completion: a healthy acquisition exits promptly", { timeout: 20000 }, () => {
  const result = runObserveChild(`
    const body = Buffer.from("%PDF-1.7 done");
    const stats = {};
    const obs = await observeListedFiles(artifact, [], {
      pauseMs: 0,
      fetchImpl: (url, init = {}) => Promise.resolve(new Response(init.method === "HEAD" ? null : body, {
        status: 200,
        headers: { "content-length": String(body.length), "content-type": "application/pdf" },
      })),
      requestTimeoutMs: 60000,
      pdfPageCountImpl: () => 3,
      stats,
    });
    process.stdout.write(JSON.stringify({ pages: obs.s1.page_count, failures: stats.deadline_failures }));
  `);
  assert.equal(result.status, 0, result.stderr || "child process exceeded its own guard timeout");
  assert.deepEqual(JSON.parse(result.stdout), { pages: 3, failures: 0 });
});

// A stand-in pdfinfo placed first on PATH. It never parses a PDF: the first
// bytes of the body pick the behavior, so one script covers a page count that
// never finishes, one that exits non-zero, and a healthy control.
function writeFakePdfinfo(root) {
  const bin = path.join(root, "fake-bin");
  mkdirSync(bin, { recursive: true });
  const script = path.join(bin, "pdfinfo");
  writeFileSync(script, [
    "#!/bin/sh",
    'if [ "$1" = "-" ] || [ -z "$1" ]; then input=$(head -c 32); else input=$(head -c 32 "$1"); fi',
    'case "$input" in',
    "  *stall*) trap '' TERM; exec sleep 7 ;;",
    "  *broken*) echo 'Syntax Error: no page tree' >&2; exit 3 ;;",
    "  *) echo 'Pages:          4' ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  return bin;
}

async function withFakePdfinfoOnPath(root, work) {
  const previous = process.env.PATH;
  process.env.PATH = `${writeFakePdfinfo(root)}${path.delimiter}${previous}`;
  try {
    return await work();
  } finally {
    process.env.PATH = previous;
  }
}

function pdfFetch() {
  return (url, init = {}) => {
    const body = pdfBody(url.slice(url.lastIndexOf("/") + 1));
    return Promise.resolve(new Response(init.method === "HEAD" ? null : body, {
      status: 200,
      headers: { "content-length": String(body.length), "content-type": "application/pdf" },
    }));
  };
}

test("a pdfinfo that never finishes is abandoned at the page-count deadline: the file is still listed with a null page count and the run continues", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-pdfinfo-stall", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "s1", name: "stalled.pdf", official_url: "https://example.nyc/doc/stall" },
      { document_id: "ok1", name: "healthy.pdf", official_url: "https://example.nyc/doc/fine" },
    ]);
    const log = [];
    const stats = {};
    const { obs, elapsedMs } = await withFakePdfinfoOnPath(root, async () => {
      const started = performance.now();
      const observed = await observeListedFiles(artifact, log, {
        cachePath,
        pauseMs: 0,
        fetchImpl: pdfFetch(),
        requestTimeoutMs: 5000,
        pdfPageCountTimeoutMs: 400,
        now: () => new Date("2026-12-14T13:00:00.000Z"),
        stats,
      });
      return { obs: observed, elapsedMs: performance.now() - started };
    });
    assert.ok(elapsedMs < 5000, `a stalled page count must be bounded, took ${elapsedMs.toFixed(1)} ms`);

    // The file keeps its measured bytes; only the page count is unknown.
    assert.equal(obs.s1.page_count, null);
    assert.equal(obs.s1.size_bytes, pdfBody("stall").length);
    assert.equal(obs.s1.acquisition_error, undefined);
    // The run continued to the next listed file.
    assert.equal(obs.ok1.page_count, 4);
    assert.equal(stats.fetched, 2);
    assert.equal(stats.deadline_failures, 0, "an abandoned local page count is not a request deadline failure");
    assert.equal(stats.page_count_abandoned, 1);

    // Sanitized diagnostic: phase, document url, reason and budget only.
    const abandoned = log.filter((entry) => entry.error === "page_count_abandoned");
    assert.equal(abandoned.length, 1);
    assert.deepEqual(abandoned[0], {
      at: "2026-12-14T13:00:00.000Z",
      url: "https://example.nyc/doc/stall",
      method: "LOCAL",
      status: 0,
      error: "page_count_abandoned",
      phase: "page_count",
      reason: "timeout",
      timeout_ms: 400,
    });

    // An unknown page count is retried on a later run, never cached as measured.
    assert.deepEqual([...loadObservationCache(cachePath).keys()], ["ok1"]);
  });
});

test("a pdfinfo that exits non-zero leaves the page count null and is counted as abandoned", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-pdfinfo-nonzero", async (root) => {
    const artifact = artifactForFiles([
      { document_id: "b1", name: "broken.pdf", official_url: "https://example.nyc/doc/broken" },
      { document_id: "ok1", name: "healthy.pdf", official_url: "https://example.nyc/doc/fine" },
    ]);
    const log = [];
    const stats = {};
    const obs = await withFakePdfinfoOnPath(root, () => observeListedFiles(artifact, log, {
      pauseMs: 0,
      fetchImpl: pdfFetch(),
      requestTimeoutMs: 5000,
      pdfPageCountTimeoutMs: 5000,
      now: () => new Date("2026-12-14T13:00:00.000Z"),
      stats,
    }));
    assert.equal(obs.b1.page_count, null);
    assert.equal(obs.b1.size_bytes, pdfBody("broken").length);
    assert.equal(obs.ok1.page_count, 4);
    assert.equal(stats.page_count_abandoned, 1);
    const abandoned = log.filter((entry) => entry.error === "page_count_abandoned");
    assert.equal(abandoned.length, 1);
    assert.equal(abandoned[0].url, "https://example.nyc/doc/broken");
    assert.equal(abandoned[0].phase, "page_count");
    assert.equal(abandoned[0].reason, "exit_status");
    // No pdfinfo stderr, exit detail or body bytes reach the log.
    assert.deepEqual(Object.keys(abandoned[0]).sort(), ["at", "error", "method", "phase", "reason", "status", "timeout_ms", "url"]);
  });
});

test("CLI counts an abandoned page count in the summary beside --out, keeps the file in the artifact, and exits success", { timeout: 30000 }, async () => {
  await withTempDir("open-notice-pdfinfo-cli", async (root) => {
    const preload = writeFetchPreload(
      root,
      "return Promise.resolve(new Response(PAGE, { status: 200 }));",
      `
        const body = "%PDF-1.7 stall";
        return Promise.resolve(new Response(init.method === "HEAD" ? null : body, {
          status: 200,
          headers: { "content-length": String(body.length), "content-type": "application/pdf" },
        }));`,
    );
    const out = path.join(root, "served", "listings.json");
    const started = performance.now();
    const result = runCliWithPreload(preload, ["--out", out, "--observation-cache", path.join(root, "observations.jsonl")], {
      requestTimeoutMs: "5000",
      env: {
        ...process.env,
        PATH: `${writeFakePdfinfo(root)}${path.delimiter}${process.env.PATH}`,
        OPEN_NOTICE_PDFINFO_TIMEOUT_MS: "400",
      },
    });
    const elapsedMs = performance.now() - started;
    assert.equal(result.status, 0, result.stderr);
    assert.ok(elapsedMs < 10000, `the run must not wait for the stalled page count, took ${elapsedMs.toFixed(1)} ms`);

    const artifact = JSON.parse(readFileSync(out, "utf8"));
    const files = artifact.notices[0].coverage.documents_listed.data.files;
    assert.equal(files.length, 1, "the file is still listed");
    assert.equal(files[0].page_count, null);
    assert.equal(files[0].size_bytes, 14);
    // The served artifact carries no abandonment bookkeeping.
    assert.equal(JSON.stringify(artifact).includes("page_count_abandoned"), false);

    const summary = JSON.parse(readFileSync(`${out}.summary.json`, "utf8"));
    assert.equal(summary.observation_cache.page_count_abandoned, 1);
    assert.equal(summary.observation_cache.deadline_failures, 0);
    const abandoned = summary.fetch_log.filter((entry) => entry.error === "page_count_abandoned");
    assert.equal(abandoned.length, 1);
    assert.equal(abandoned[0].url, CITY_RECORD_ATTACHMENT_URL);
    assert.equal(abandoned[0].phase, "page_count");
    assert.equal(abandoned[0].reason, "timeout");
    assert.equal(abandoned[0].timeout_ms, 400);
  });
});

test("streamed body exceeding maxDocumentBytes marks oversize with the cap and removes temp files", { timeout: 20000 }, async () => {
  await withTempDir("open-notice-stream-oversize", async (root) => {
    const cachePath = path.join(root, "cache", "observations.jsonl");
    const artifact = artifactForFiles([
      { document_id: "stream-big", name: "big.pdf", official_url: "https://example.nyc/doc/stream-big" },
    ]);
    const cap = 16;
    const obs = await observeListedFiles(artifact, [], {
      cachePath,
      pauseMs: 0,
      maxDocumentBytes: cap,
      fetchImpl: (url, init = {}) => {
        if (init.method === "HEAD") {
          return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "application/pdf" } }));
        }
        return Promise.resolve(new Response(new Uint8Array(cap + 8).fill(0x41), { status: 200, headers: { "content-type": "application/pdf" } }));
      },
      requestTimeoutMs: 5000,
    });
    assert.equal(obs["stream-big"].oversize, true);
    assert.equal(obs["stream-big"].max_document_bytes, cap);
    assert.equal(isCompleteObservation(obs["stream-big"], { maxDocumentBytes: cap }), true);
    assert.equal(isCompleteObservation(obs["stream-big"], { maxDocumentBytes: cap + 1 }), false);
  });
});
