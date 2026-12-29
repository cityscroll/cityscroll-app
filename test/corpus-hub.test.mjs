import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { BROWSE_OBJECTS } from "../site/browse_view.mjs";
import {
  DOCUMENT_CORPUS_ROUTE,
  DOCUMENT_CORPUS_VIEW_LIMITS,
  advanceFilteredExport,
  corpusCounts,
  corpusStateHref,
  createCorpusIo,
  createFilteredExportJob,
  exportProblemMessage,
  filteredExportIsComplete,
  finishFilteredExport,
  flattenMatches,
  mountDocumentCorpus,
  pageCitationId,
  pagePermalink,
  pageReportTarget,
  parseCorpusState,
  refusalMessage,
  renderCorpusCounts,
  renderCorpusDownloads,
  renderCorpusVintage,
  renderDocumentCorpusLanding,
  renderHistory,
  renderOriginal,
  renderPagePreview,
  renderResultGroups,
  resultSummary,
} from "../site/document_corpus_view.mjs";
import { resolveReportTarget, reportTargetIdentity } from "../site/report_target.mjs";
import { buildDocumentCorpusDocument } from "../tools/build_primary_documents.mjs";
import {
  CONFORMANCE_CASE_IDS,
  CONFORMANCE_INPUT_DIGEST,
  createCorpusFixture,
  fixtureCounts,
} from "./support/document_corpus_fixture.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const SMALL = Object.freeze({ ...DOCUMENT_CORPUS_VIEW_LIMITS, export_page_size: 20, export_read_batch: 6 });

function served() {
  const fixture = createCorpusFixture();
  fixture.publish("fixture-1");
  const io = createCorpusIo({ fetchImpl: fixture.fetch, runtime: { CROL_API_ORIGIN: "https://fixture.invalid" } });
  return { fixture, io };
}

async function exportFor(io, state, releaseId = "fixture-1") {
  const job = createFilteredExportJob({ releaseId, state });
  await advanceFilteredExport(job, io, { limits: SMALL });
  return job;
}

test("route state keeps valid filters, drops what the search read would refuse, and round-trips", () => {
  const state = parseCorpusState("?q=%20open%20%20space%20&family=notices&method=ocr&date_from=2026-01-01&date_to=2026-02-01&agency=Not%20A%20Key&utm=x");
  assert.equal(state.q, "open space");
  assert.deepEqual(state.filters, { family: "notices", date_from: "2026-01-01", date_to: "2026-02-01", method: "ocr" });
  assert.deepEqual(state.rejected, ["agency"]);
  assert.equal(corpusStateHref(state), "/browse/documents/?q=open+space&family=notices&date_from=2026-01-01&date_to=2026-02-01&method=ocr");
  assert.deepEqual(parseCorpusState(new URL(corpusStateHref(state), "https://x.invalid").search).filters, state.filters);
  assert.deepEqual(parseCorpusState("?date_from=2026-03-01&date_to=2026-02-01").filters, {});
  // A page link needs all three parts; a partial one is ignored rather than guessed.
  assert.equal(parseCorpusState("?release=fixture-1&page=2").doc, null);
  const key = "ab".repeat(32);
  const link = pagePermalink("fixture-1", key, 2, state);
  const reopened = parseCorpusState(new URL(link, "https://x.invalid").search);
  assert.deepEqual([reopened.release, reopened.doc, reopened.page, reopened.q], ["fixture-1", key, 2, "open space"]);
});

test("counts show distinct files apart from appearances, and never show an unpublished figure as zero", async () => {
  const { io } = served();
  const coverage = await io.release("fixture-1", "coverage.json");
  const measured = fixtureCounts();
  assert.deepEqual(Object.fromEntries(corpusCounts(coverage).map((row) => [row.id, row.value])), measured);
  assert.deepEqual(measured, { files: 3, appearances: 5, pages: 136, ocr_pages: 1, unread_pages: 2, preserved_files: 2 });
  assert.notEqual(measured.files, measured.appearances);
  const html = renderCorpusCounts(coverage);
  for (const [id, value] of Object.entries(measured)) assert.match(html, new RegExp(`data-corpus-count="${id}" data-corpus-count-value="${value}"`));
  const partial = renderCorpusCounts({ counts: { files: 3 } });
  assert.match(partial, /data-corpus-count="unread_pages" data-corpus-count-value=""/);
  assert.match(partial, /Not published/);
  assert.doesNotMatch(partial, /data-corpus-count="unread_pages" data-corpus-count-value="0"/);
  assert.match(renderCorpusCounts({}), /data-corpus-counts-state="not_published"/);
});

test("both conformance cases are found, grouped by document, cited by release and page, and marked by how the text was read", async () => {
  const { fixture, io } = served();
  assert.deepEqual(CONFORMANCE_CASE_IDS, ["text-pdf", "mixed-pdf-with-ocr-on"]);
  const native = await io.search(parseCorpusState("?q=%22page+two%22+omega"), {});
  assert.equal(native.counts.pages, 1);
  const textPdf = fixture.documents.find((document) => document.title.endsWith("text-pdf"));
  assert.equal(native.groups[0].document_key, textPdf.key);
  assert.equal(native.groups[0].pages[0].citation.id, pageCitationId("fixture-1", textPdf.key, 2));
  const html = renderResultGroups(native.groups, { releaseId: native.release_id, state: parseCorpusState("?q=omega") });
  assert.match(html, /data-corpus-method="native"[^>]*>Text in the file</);
  assert.match(html, /Appears in 2 records/);
  assert.match(html, new RegExp(`href="/browse/documents/\\?q=omega&amp;release=fixture-1&amp;doc=${textPdf.key}&amp;page=2"`));

  const scanned = await io.search(parseCorpusState("?q=tiger"), {});
  const mixed = fixture.documents.find((document) => document.title.endsWith("mixed-pdf-with-ocr-on"));
  assert.equal(scanned.groups[0].document_key, mixed.key);
  assert.deepEqual(flattenMatches(scanned.groups)[0].methods, ["ocr"]);
  const scannedHtml = renderResultGroups(scanned.groups, { releaseId: scanned.release_id });
  assert.match(scannedHtml, /Machine-read from a scan/);
  assert.match(scannedHtml, /Not checked by a person/);
  assert.doesNotMatch(scannedHtml, /verified/i);
  // A record with no page here is named but not linked.
  assert.match(scannedHtml, /<li>Earlier posting with no page here/);
  assert.equal(resultSummary(scanned, 1), "1 page in 1 document · showing 1 · 0 with text in the file · 1 machine-read from a scan.");
  assert.equal(resultSummary({ counts: { pages: 0 } }, 0), "No pages match. Try fewer words, or clear a filter.");
});

test("a page preview carries its stable link, source, and a correction target naming the immutable page", async () => {
  const { fixture, io } = served();
  const state = parseCorpusState("?q=alpha");
  const [textPdf, mixed, register] = ["text-pdf", "mixed-pdf-with-ocr-on", "(fixture)"].map((tail) => fixture.documents.find((document) => document.title.endsWith(tail)));
  const page = await io.page("fixture-1", textPdf.key, 1);
  const observations = await io.observations("fixture-1", textPdf.key);
  const html = renderPagePreview({ page, observations, state, methods: ["native"], title: textPdf.title, position: { index: 0, total: 2 } });
  const citation = pageCitationId("fixture-1", textPdf.key, 1);
  assert.match(html, new RegExp(`data-corpus-citation>${citation}<`));
  assert.match(html, /CONFORMANCE PAGE ONE ALPHA/);
  assert.match(html, /data-corpus-original="official_link"/);
  assert.match(html, /Appears in 2 records/);
  assert.match(html, /data-corpus-step="-1" disabled/);
  assert.doesNotMatch(html, /data-corpus-step="1" disabled/);
  const target = pageReportTarget({ releaseId: "fixture-1", documentKey: textPdf.key, page: 1, title: textPdf.title, state });
  assert.equal(target.object_id, citation);
  assert.equal(target.canonical_url, `/browse/documents/?q=alpha&release=fixture-1&doc=${textPdf.key}&page=1`);
  assert.equal(reportTargetIdentity(resolveReportTarget(target)), target.target_id);
  assert.ok(target.target_id.includes(encodeURIComponent(citation)));
  const embedded = JSON.parse(/data-report-target="([^"]+)"/.exec(html)[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
  assert.equal(embedded.object_id, citation);

  assert.match(renderOriginal((await io.page("fixture-1", mixed.key, 1)).original), /data-corpus-original="approved_manifest"/);
  // A withheld original and an unread page never produce a link or text.
  const unread = await io.page("fixture-1", register.key, 65);
  assert.equal(unread.text_status, "blocked");
  const unreadHtml = renderPagePreview({ page: unread, state });
  assert.match(unreadHtml, /data-corpus-text-state="blocked"/);
  assert.match(unreadHtml, /data-corpus-original="withheld"/);
  assert.doesNotMatch(unreadHtml, /data-corpus-original="(official_link|approved_manifest)"/);
});

test("a filtered download holds every matching page across several result pages, with counts and a checksum", async () => {
  const { io } = served();
  const started = performance.now();
  const job = await exportFor(io, parseCorpusState("?q=conformance"));
  const elapsedMs = performance.now() - started;
  assert.equal(job.problem, null);
  assert.equal(job.expected.pages, 133);
  assert.equal(job.pages.length, 133);
  assert.ok(filteredExportIsComplete(job));
  // 133 pages at 20 per listing read is 7 reads; 133 pages at 6 per batch is 133 page reads.
  assert.equal(job.reads, 7 + 133);
  const file = await finishFilteredExport(job);
  assert.equal(file.complete, true);
  assert.match(file.filename, /^cityscroll-documents-fixture-1-matches-[a-f0-9]{12}\.jsonl$/);
  const [headerLine, ...rows] = file.text.trimEnd().split("\n");
  const header = JSON.parse(headerLine);
  assert.deepEqual([header.complete, header.expected_pages, header.listed_pages, header.written_pages], [true, 133, 133, 133]);
  assert.equal(header.rows_sha256, sha256(`${rows.join("\n")}\n`));
  assert.equal(rows.length, 133);
  assert.equal(new Set(rows.map((row) => JSON.parse(row).citation)).size, 133);
  for (const row of rows.map((line) => JSON.parse(line))) {
    assert.equal(row.release_id, "fixture-1");
    assert.equal(row.text_sha256, sha256(Buffer.from(row.text.normalize("NFC"))));
  }
  console.log(JSON.stringify({
    receipt: "documents route filtered download",
    input_digest: CONFORMANCE_INPUT_DIGEST,
    conformance_cases: CONFORMANCE_CASE_IDS,
    counts: { expected_pages: 133, written_pages: rows.length, documents: 3 },
    resource_use: { reads: job.reads, bytes: file.text.length, elapsed_ms: Math.round(elapsedMs) },
    differences: 0,
  }));

  // A scoped download is exact for its scope too.
  const scoped = await exportFor(io, parseCorpusState("?q=conformance&family=notices"));
  assert.equal((await finishFilteredExport(scoped)).header.written_pages, 2);
});

test("failure control: a read that fails mid-download resumes to the same file as an uninterrupted run", async () => {
  const { fixture, io } = served();
  const state = parseCorpusState("?q=conformance");
  const clean = await finishFilteredExport(await exportFor(io, state));
  const job = createFilteredExportJob({ releaseId: "fixture-1", state });
  fixture.controls.failPageReads = 1;
  await advanceFilteredExport(job, io, { limits: SMALL });
  assert.deepEqual(job.problem, { reason: "documents_object_unavailable", expired: false, resumable: true });
  assert.ok(job.lines.length < job.pages.length);
  const partial = await finishFilteredExport(job);
  assert.equal(partial.complete, false);
  assert.match(partial.filename, /\.INCOMPLETE\.jsonl$/);
  assert.equal(JSON.parse(partial.text.split("\n")[0]).complete, false);
  await advanceFilteredExport(job, io, { limits: SMALL });
  assert.equal(job.problem, null);
  const resumed = await finishFilteredExport(job);
  assert.equal(resumed.header.rows_sha256, clean.header.rows_sha256);
  assert.equal(resumed.filename, clean.filename);
});

test("failure control: a release change expires the download, which can only be saved as incomplete", async () => {
  const { fixture, io } = served();
  const job = createFilteredExportJob({ releaseId: "fixture-1", state: parseCorpusState("?q=conformance") });
  fixture.resetSearchCount();
  fixture.controls.expireAfterSearches = 1;
  await advanceFilteredExport(job, io, { limits: SMALL });
  assert.deepEqual(job.problem, { reason: "stale_cursor", expired: true, resumable: false });
  assert.match(exportProblemMessage(job.problem), /release changed/);
  const file = await finishFilteredExport(job);
  assert.equal(file.complete, false);
  assert.equal(file.header.incomplete_reason, "stale_cursor");
  assert.equal(file.header.written_pages, 0);
  // Started again, it completes on the release now being served.
  const fresh = await exportFor(io, parseCorpusState("?q=conformance"), "fixture-2");
  assert.ok(filteredExportIsComplete(fresh));
  assert.equal((await finishFilteredExport(fresh)).header.release_id, "fixture-2");
});

test("failure control: page text that does not match its checksum stops the download", async () => {
  const { fixture, io } = served();
  const target = fixture.documents.find((document) => document.title.endsWith("text-pdf"));
  fixture.controls.corruptPage = `${target.key}/2.json`;
  const job = await exportFor(io, parseCorpusState("?q=conformance&family=notices"));
  assert.equal(job.problem.reason, "page_text_mismatch");
  assert.equal((await finishFilteredExport(job)).complete, false);
});

test("failure control: a count that differs from the search is never called complete", async () => {
  const { io } = served();
  const job = await exportFor(io, parseCorpusState("?q=conformance&family=notices"));
  job.expected.pages = 3;
  assert.equal(filteredExportIsComplete(job), false);
  assert.equal((await finishFilteredExport(job)).header.incomplete_reason, "count_difference");
  const tooMany = createFilteredExportJob({ releaseId: "fixture-1", state: parseCorpusState("?q=conformance") });
  await advanceFilteredExport(tooMany, io, { limits: { ...SMALL, export_max_pages: 30 } });
  assert.deepEqual(tooMany.problem, { reason: "too_many_pages", expired: false, resumable: false });
});

test("failure controls: no release, a refused search, an index behind its release and a withdrawn document are each stated", async () => {
  const empty = createCorpusFixture();
  const emptyIo = createCorpusIo({ fetchImpl: empty.fetch, runtime: {} });
  assert.equal((await emptyIo.status()).state, "no_release");
  await assert.rejects(emptyIo.history(), (error) => error.status === 404);

  const { fixture, io } = served();
  await assert.rejects(io.search(parseCorpusState("?q=%22%22"), {}), (error) => error.reason === "unbounded_scan" && error.status === 400);
  assert.match(refusalMessage("unbounded_scan"), /at least one word/);
  fixture.publish("fixture-2", { index: false });
  await assert.rejects(io.search(parseCorpusState("?q=alpha"), {}), (error) => error.reason === "stale_index" && error.status === 503);
  assert.match(refusalMessage("stale_index"), /paused until it catches up/);

  const key = fixture.documents[0].key;
  fixture.writeHead({ withdrawn_document_keys: [key] });
  await assert.rejects(io.page("fixture-2", key, 1), (error) => error.reason === "document_withdrawn" && error.status === 410);
});

test("downloads list only files the release publishes, scoped by family, and say when they were withdrawn", async () => {
  const { io } = served();
  const checksums = await io.release("fixture-1", "downloads/checksums.json");
  const all = renderCorpusDownloads(checksums, { state: parseCorpusState("") });
  assert.match(all, /data-corpus-download-scope="complete" open/);
  assert.match(all, /data-corpus-download-scope="family"/);
  assert.match(all, /data-corpus-download-scope="month"/);
  assert.equal((all.match(/data-corpus-file=/g) || []).length, checksums.files.length);
  for (const file of checksums.files) assert.ok(all.includes(`href="${file.path}"`) && all.includes(file.sha256));
  const scoped = renderCorpusDownloads(checksums, { state: parseCorpusState("?family=notices") });
  assert.match(scoped, /Family: notices \(1\)/);
  assert.doesNotMatch(scoped, /data-corpus-file="family:meetings/);
  assert.match(renderCorpusDownloads(checksums, { revoked: true }), /data-corpus-downloads-state="revoked"/);
  assert.match(renderCorpusDownloads({ files: [] }), /data-corpus-downloads-state="none"/);

  const status = await io.status();
  const history = await io.history();
  assert.match(renderCorpusVintage(status, history), /Release <code>fixture-1<\/code>, published <time datetime="2026-12-20">/);
  assert.match(renderCorpusVintage({ ...status, state: "retained_prior" }, history), /data-corpus-retained/);
  assert.match(renderHistory(history), /data-corpus-history-row="fixture-1"/);
  assert.match(renderHistory({ releases: [] }), /data-corpus-history-state="none"/);
});

test("the Documents route is a Data Hub document that works before script runs", () => {
  assert.equal(BROWSE_OBJECTS.documents.route, DOCUMENT_CORPUS_ROUTE);
  const shell = readFileSync("site/index.html", "utf8");
  assert.match(shell, /<a class="tabbtn" href="\/browse\/documents\/" data-tab="documents">Documents<\/a>/);
  const html = buildDocumentCorpusDocument(shell);
  assert.match(html, /<title>Documents · Browse · CityScroll<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/cityscroll.org\/browse\/documents\/">/);
  assert.match(html, /<body data-primary-context="browse" data-browse-surface="documents"/);
  assert.match(html, /class="tabbtn active" href="\/browse\/documents\/" data-tab="documents" aria-current="page"/);
  // The other record types stay one link away, and this route does not load the app that would replace it.
  for (const route of ["/browse/contracts/", "/browse/people/", "/browse/zoning/", "/browse/rules/", "/browse/meetings/", "/browse/exams/"]) {
    assert.ok(html.includes(`class="tabbtn" href="${route}"`), `${route} tab is kept`);
  }
  assert.doesNotMatch(html, /src="app\/main\.mjs"/);
  assert.match(html, /<script type="module" src="\/document_corpus_view\.mjs"><\/script>/);
  assert.match(html, /<script src="i18n\.js/);
  const landing = renderDocumentCorpusLanding();
  assert.ok(html.includes(landing));
  assert.match(landing, /<noscript>[\s\S]*\/data\/documents\/downloads\/checksums\.json[\s\S]*<\/noscript>/);
  assert.match(landing, /<form[^>]*method="get" action="\/browse\/documents\/" role="search"/);
  // Nothing is promised before a release is read: no counts, files or matches are pre-rendered.
  assert.doesNotMatch(landing, /data-corpus-count=|data-corpus-file=|data-corpus-group=/);
  assert.doesNotMatch(landing, /verified|\/Users\/|localhost/i);
});

test("before any release is published, the page's reads all answer and it says nothing is served", async () => {
  const fixture = createCorpusFixture();
  const answered = [];
  const fetchImpl = async (input, init) => {
    const response = await fixture.fetch(input, init);
    answered.push([String(input), response.status]);
    return response;
  };
  const elements = new Map();
  const element = () => ({ innerHTML: "", value: "", hidden: true, dataset: {}, elements: new Proxy({}, { get: (all, name) => (all[name] ??= { value: "" }) }) });
  const root = {
    ownerDocument: {},
    dataset: {},
    addEventListener() {},
    querySelector: (selector) => elements.get(selector) ?? elements.set(selector, element()).get(selector),
  };
  const runtime = { location: { search: "" }, addEventListener() {} };
  await mountDocumentCorpus(root, { runtime, io: createCorpusIo({ fetchImpl, runtime }) }).start();

  assert.deepEqual(answered, [["/data/documents/status.json", 200]]);
  assert.match(root.querySelector("[data-corpus-status]").innerHTML, /data-corpus-state="no_release"/);
});
