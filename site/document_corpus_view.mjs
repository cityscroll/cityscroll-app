/**
 * Documents in the Data Hub: search the pages of the served Documents release,
 * open one cited page with its source, and download text.
 *
 * Everything here reads the public release contract. Counts come from the
 * release's coverage file, matches from the page search read, page text from
 * the release-pinned page read, and ready-made files from the release's
 * checksum list. Nothing is read from a publisher and no page is read by
 * machine at request time.
 *
 * A filtered download is built in this browser: every matching page is listed
 * by walking the search cursor of one release, then each listed page is read
 * from that same release in small batches. The file states how many pages were
 * expected and written and carries a SHA-256 of its rows. A download that
 * stops early is saved only under a name and header that say it is incomplete.
 */
import { buildReportTarget } from "./report_target.mjs";

export const DOCUMENT_CORPUS_ROUTE = "/browse/documents/";
export const DOCUMENT_CORPUS_DATA_BASE = "/data/documents/";
export const DOCUMENT_CORPUS_SEARCH_PATH = "/documents/search";
export const DOCUMENT_CORPUS_EXPORT_SCHEMA = "cityscroll.document_corpus_filtered_export.v1";

/** Client work is bounded the same way the reads are. */
export const DOCUMENT_CORPUS_VIEW_LIMITS = Object.freeze({
  result_page_size: 20,
  export_page_size: 50,
  export_max_pages: 2000,
  export_read_batch: 6,
  export_max_bytes: 32 * 1024 * 1024,
  listed_downloads: 60,
});

export const DOCUMENT_CORPUS_FILTERS = Object.freeze([
  "family", "agency", "source", "type", "date_from", "date_to", "method", "supersession", "completeness",
]);

const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,95}$/;
const DOCUMENT_KEY_RE = /^[a-f0-9]{16,64}$/;
const PAGE_RE = /^[1-9][0-9]{0,5}$/;
const CLOSED_VALUES = Object.freeze({
  method: ["native", "ocr"],
  supersession: ["current", "superseded"],
  completeness: ["complete", "partial"],
});

/** Plain words for how a page's text was read. Machine text is never presented as checked. */
export const TEXT_METHOD_MARKS = Object.freeze({
  native: Object.freeze({ label: "Text in the file", note: "Text the file itself carries." }),
  ocr: Object.freeze({ label: "Machine-read from a scan", note: "Read from an image by software. Not checked by a person." }),
});

const REFUSAL_MESSAGES = Object.freeze({
  unbounded_scan: "Enter at least one word or a phrase in quotes.",
  query_too_long: "That search is too long. Use fewer words.",
  phrase_too_long: "That phrase is too long. Use fewer words.",
  too_many_terms: "That search has too many separate words. Use fewer.",
  invalid_filter: "One of the filters is not valid. Clear the filters and try again.",
  invalid_cursor: "That list position is no longer valid. Search again.",
  stale_cursor: "The Documents release changed while you were reading. Search again to use the current release.",
  documents_not_indexed: "Page search is not available for the current release yet.",
  stale_index: "Page search is behind the current release, so it is paused until it catches up.",
  documents_unavailable: "Documents search is not answering right now.",
});

export function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (ch) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function cleanText(value, max = 240) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function count(value) {
  return Number.isFinite(value) ? Number(value).toLocaleString("en-US") : null;
}

function validFilter(field, value) {
  if (field === "date_from" || field === "date_to") return DATE_RE.test(value);
  if (Object.hasOwn(CLOSED_VALUES, field)) return CLOSED_VALUES[field].includes(value);
  return KEY_RE.test(value);
}

/**
 * Read route state from a query string. Unknown keys are ignored; a known key
 * with a value the search read would refuse is dropped and reported, so the
 * page never sends a request it knows will be refused.
 */
export function parseCorpusState(search = "") {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(String(search || "").replace(/^\?/, ""));
  const state = { q: cleanText(params.get("q")), filters: {}, release: null, doc: null, page: null, rejected: [] };
  for (const field of DOCUMENT_CORPUS_FILTERS) {
    const value = String(params.get(field) ?? "").trim();
    if (!value) continue;
    if (validFilter(field, value)) state.filters[field] = value;
    else state.rejected.push(field);
  }
  if (state.filters.date_from && state.filters.date_to && state.filters.date_from > state.filters.date_to) {
    delete state.filters.date_from;
    delete state.filters.date_to;
    state.rejected.push("date_from", "date_to");
  }
  const release = String(params.get("release") ?? "");
  const doc = String(params.get("doc") ?? "");
  const page = String(params.get("page") ?? "");
  if (RELEASE_ID_RE.test(release) && DOCUMENT_KEY_RE.test(doc) && PAGE_RE.test(page)) {
    state.release = release;
    state.doc = doc;
    state.page = Number(page);
  } else if (release || doc || page) {
    state.rejected.push("page");
  }
  return state;
}

/** Canonical query string: search text, filters in a fixed order, then the open page. */
export function corpusStateQuery(state = {}, { withPage = true } = {}) {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  for (const field of DOCUMENT_CORPUS_FILTERS) {
    if (state.filters?.[field]) params.set(field, state.filters[field]);
  }
  if (withPage && state.release && state.doc && state.page) {
    params.set("release", state.release);
    params.set("doc", state.doc);
    params.set("page", String(state.page));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function corpusStateHref(state, options) {
  return `${DOCUMENT_CORPUS_ROUTE}${corpusStateQuery(state, options)}`;
}

/** The immutable reference to one page of one release. */
export function pageCitationId(releaseId, documentKey, page) {
  return `documents:${releaseId}:${documentKey}:p${page}`;
}

/** A link that always opens the same page of the same release. */
export function pagePermalink(releaseId, documentKey, page, state = {}) {
  return corpusStateHref({ ...state, release: releaseId, doc: documentKey, page });
}

export function pageDataPath(releaseId, documentKey, page) {
  return `${DOCUMENT_CORPUS_DATA_BASE}releases/${releaseId}/pages/${documentKey}/${page}.json`;
}

export function observationsDataPath(releaseId, documentKey) {
  return `${DOCUMENT_CORPUS_DATA_BASE}releases/${releaseId}/observations/${documentKey}.json`;
}

export function searchRequestPath(state, { cursor = null, pageSize = DOCUMENT_CORPUS_VIEW_LIMITS.result_page_size } = {}) {
  const params = new URLSearchParams();
  params.set("q", state.q || "");
  for (const field of DOCUMENT_CORPUS_FILTERS) {
    if (state.filters?.[field]) params.set(field, state.filters[field]);
  }
  if (cursor) params.set("cursor", cursor);
  params.set("page_size", String(pageSize));
  return `${DOCUMENT_CORPUS_SEARCH_PATH}?${params}`;
}

export function refusalMessage(reason) {
  return REFUSAL_MESSAGES[reason] || "Documents search could not answer that request.";
}

const COUNT_ROWS = Object.freeze([
  ["files", "distinct files", "Each file is counted once, however many records link to it."],
  ["appearances", "places a file appears", "One file linked from three records is three appearances."],
  ["pages", "pages", "Pages across the distinct files."],
  ["ocr_pages", "pages machine-read from a scan", "Read from an image by software. Not checked by a person."],
  ["unread_pages", "pages not read yet", "Scanned pages with no text in this release."],
  ["preserved_files", "original files kept", "Files whose original bytes this release keeps."],
]);

/**
 * The release's published counts. A figure the release does not publish stays
 * `null` and is shown as not published; it is never shown as zero.
 */
export function corpusCounts(coverage) {
  const counts = coverage?.counts && typeof coverage.counts === "object" ? coverage.counts : {};
  return COUNT_ROWS.map(([id, label, note]) => ({
    id,
    label,
    note,
    value: Number.isInteger(counts[id]) && counts[id] >= 0 ? counts[id] : null,
  }));
}

export function renderCorpusCounts(coverage) {
  const rows = corpusCounts(coverage);
  if (rows.every((row) => row.value == null)) {
    return '<p class="doc-corpus-note" data-corpus-counts-state="not_published">This release does not publish its file and page counts.</p>';
  }
  const cells = rows.map((row) => `<div class="doc-corpus-count" data-corpus-count="${esc(row.id)}" data-corpus-count-value="${row.value ?? ""}">
      <dt>${esc(row.label)}</dt>
      <dd>${row.value == null ? '<span class="doc-corpus-muted">Not published</span>' : esc(count(row.value))}</dd>
      <dd class="doc-corpus-count-note">${esc(row.note)}</dd>
    </div>`).join("");
  return `<dl class="doc-corpus-counts">${cells}</dl>`;
}

/** Which release is being read, and whether it is the newest candidate. */
export function renderCorpusVintage(status, history) {
  const releaseId = cleanText(status?.release_id, 96);
  if (!releaseId) return "";
  const row = (history?.releases || []).find((item) => item?.release_id === releaseId);
  const published = /^\d{4}-\d{2}-\d{2}/.test(String(row?.published_at || "")) ? String(row.published_at).slice(0, 10) : null;
  const retained = status?.state === "retained_prior"
    ? ' <span class="doc-corpus-mark doc-corpus-mark-warn" data-corpus-retained>A newer release did not pass its checks, so the last approved release is shown.</span>'
    : "";
  return `<p class="doc-corpus-vintage" data-corpus-release="${esc(releaseId)}">Release <code>${esc(releaseId)}</code>${published ? `, published <time datetime="${esc(published)}">${esc(published)}</time>` : ", publication date not published"}.${retained}</p>`;
}

function methodMarks(evidence = []) {
  return [...new Set(evidence.map((item) => item?.method).filter((method) => Object.hasOwn(TEXT_METHOD_MARKS, method)))];
}

function renderMethodMarks(methods) {
  return methods.map((method) => `<span class="doc-corpus-mark doc-corpus-mark-${esc(method)}" data-corpus-method="${esc(method)}" title="${esc(TEXT_METHOD_MARKS[method].note)}">${esc(TEXT_METHOD_MARKS[method].label)}</span>`).join(" ");
}

function safeHref(value) {
  const href = String(value || "");
  if (/^\/(?!\/)[^\s\\]*$/.test(href) || /^https:\/\/[^\s]+$/.test(href)) return href;
  return null;
}

function renderCivicLinks(links = []) {
  const items = links.map((link) => {
    const label = cleanText(link?.label || link?.ref, 240);
    if (!label) return "";
    const href = safeHref(link?.href);
    const family = KEY_RE.test(String(link?.family || "")) ? ` <span class="doc-corpus-muted">${esc(link.family)}</span>` : "";
    return href
      ? `<li><a href="${esc(href)}"${href.startsWith("https://") ? ' rel="noopener noreferrer"' : ""}>${esc(label)}</a>${family}</li>`
      : `<li>${esc(label)}${family}</li>`;
  }).filter(Boolean);
  return items.length ? `<ul class="doc-corpus-links" data-corpus-links>${items.join("")}</ul>` : "";
}

/** The matched pages in reading order, each with the methods its match came from. */
export function flattenMatches(groups = []) {
  const out = [];
  for (const group of groups) {
    for (const page of group.pages || []) {
      out.push({
        document_key: group.document_key,
        page: page.page,
        title: group.title || null,
        family: group.family || null,
        methods: methodMarks(page.evidence),
        citation: page.citation?.id || null,
      });
    }
  }
  return out;
}

export function renderResultGroups(groups = [], { releaseId, state = {} } = {}) {
  return groups.map((group) => {
    const title = cleanText(group.title, 300) || "Untitled document";
    const facts = [
      group.family ? `Family: ${group.family}` : null,
      group.agency ? `Agency: ${group.agency}` : null,
      group.type ? `Type: ${group.type}` : null,
      group.date ? `Dated ${group.date}` : "Date not published",
    ].filter(Boolean).map((fact) => `<span>${esc(fact)}</span>`).join("");
    const marks = [
      group.supersession === "superseded" ? '<span class="doc-corpus-mark doc-corpus-mark-warn" data-corpus-superseded>Replaced by a later version</span>' : "",
      group.completeness === "partial" ? '<span class="doc-corpus-mark doc-corpus-mark-warn" data-corpus-partial>Some pages have no text</span>' : "",
    ].join(" ");
    const appearances = (group.links || []).length;
    const pages = (group.pages || []).map((page) => {
      const first = page.evidence?.[0];
      const href = pagePermalink(releaseId, group.document_key, page.page, state);
      return `<li class="doc-corpus-match" data-corpus-match="${esc(group.document_key)}/${esc(page.page)}">
        <a class="doc-corpus-open" href="${esc(href)}" data-corpus-open data-doc="${esc(group.document_key)}" data-page="${esc(page.page)}">Page ${esc(page.page)}</a>
        ${renderMethodMarks(methodMarks(page.evidence))}
        ${first?.excerpt ? `<p class="doc-corpus-excerpt">${esc(first.excerpt)}</p>` : ""}
      </li>`;
    }).join("");
    return `<article class="doc-corpus-group" data-corpus-group="${esc(group.document_key)}">
      <h3>${esc(title)}</h3>
      <p class="doc-corpus-facts">${facts}</p>
      ${marks.trim() ? `<p class="doc-corpus-marks">${marks}</p>` : ""}
      <ol class="doc-corpus-matches">${pages}</ol>
      ${appearances ? `<details class="doc-corpus-appearances"><summary>Appears in ${esc(count(appearances))} ${appearances === 1 ? "record" : "records"}</summary>${renderCivicLinks(group.links)}</details>` : ""}
    </article>`;
  }).join("");
}

/** One sentence that states the whole match, not just the part on screen. */
export function resultSummary(result, shownPages) {
  const counts = result?.counts || {};
  const floor = counts.exact === false ? "at least " : "";
  const pages = Number(counts.pages) || 0;
  const documents = Number(counts.documents) || 0;
  if (!pages) return "No pages match. Try fewer words, or clear a filter.";
  const native = Number(counts.by_method?.native) || 0;
  const ocr = Number(counts.by_method?.ocr) || 0;
  const parts = [
    `${floor}${count(pages)} ${pages === 1 ? "page" : "pages"} in ${floor}${count(documents)} ${documents === 1 ? "document" : "documents"}`,
    `showing ${count(shownPages)}`,
    `${count(native)} with text in the file`,
    `${count(ocr)} machine-read from a scan`,
  ];
  return `${parts.join(" · ")}.`;
}

export function renderOriginal(original) {
  if (original?.access === "official_link" && safeHref(original.url)?.startsWith("https://")) {
    return `<a href="${esc(original.url)}" rel="noopener noreferrer" data-corpus-original="official_link">Open the original at the publisher</a>`;
  }
  if (original?.access === "approved_manifest" && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(original.manifest_path || ""))) {
    return `<a href="/${esc(original.manifest_path)}" data-corpus-original="approved_manifest">Open the kept copy's file list</a>`;
  }
  return '<span class="doc-corpus-muted" data-corpus-original="withheld">The original file is not offered here.</span>';
}

/** The correction target names the page of the release, so a later release cannot change what was reported. */
export function pageReportTarget({ releaseId, documentKey, page, title = null, state = {} }) {
  try {
    return buildReportTarget({
      object_type: "document_page",
      object_id: pageCitationId(releaseId, documentKey, page),
      canonical_url: pagePermalink(releaseId, documentKey, page, { q: state.q, filters: {} }),
      object_label: `${cleanText(title, 300) || "Document"}, page ${page} (release ${releaseId})`,
    });
  } catch {
    return null;
  }
}

export function renderPagePreview({ page, observations = null, state = {}, methods = [], title = null, position = null }) {
  const releaseId = page.release_id;
  const citation = pageCitationId(releaseId, page.document_key, page.page);
  const permalink = pagePermalink(releaseId, page.document_key, page.page, state);
  const heading = `${cleanText(title, 300) || "Document"}, page ${page.page}`;
  const approved = page.text_status === "approved" && typeof page.text === "string";
  const body = approved
    ? (page.text.trim()
      ? `<pre class="doc-corpus-text" data-corpus-text tabindex="0">${esc(page.text)}</pre>`
      : '<p class="doc-corpus-note" data-corpus-text-state="empty">This page has no text in this release.</p>')
    : '<p class="doc-corpus-note" data-corpus-text-state="blocked">The text of this page is not published in this release.</p>';
  const marks = methods.length
    ? renderMethodMarks(methods)
    : '<span class="doc-corpus-muted">Each search match states how its text was read.</span>';
  const rows = Array.isArray(observations?.observations) ? observations.observations : [];
  const target = pageReportTarget({ releaseId, documentKey: page.document_key, page: page.page, title, state });
  const report = target
    ? `<button class="ui-report-issue" type="button" data-report-target="${esc(JSON.stringify(target))}" data-corpus-report aria-haspopup="dialog">Report a problem</button>`
    : '<a class="ui-report-issue ui-report-issue-fallback" href="/about.html#feedback">Feedback</a>';
  const previousDisabled = position && position.index <= 0 ? " disabled" : "";
  const nextDisabled = position && position.index >= position.total - 1 ? " disabled" : "";
  const nav = position
    ? `<nav class="doc-corpus-step" aria-label="Matches">
        <button type="button" data-corpus-step="-1"${previousDisabled}>Previous match</button>
        <span data-corpus-position>Match ${esc(count(position.index + 1))} of ${esc(count(position.total))} loaded</span>
        <button type="button" data-corpus-step="1"${nextDisabled}>Next match</button>
      </nav>`
    : "";
  return `<div class="doc-corpus-preview-inner" data-corpus-page="${esc(citation)}">
    <p><button type="button" class="doc-corpus-back" data-corpus-back>Back to results</button></p>
    <h3 id="doc-corpus-preview-heading" tabindex="-1">${esc(heading)}</h3>
    ${nav}
    <p class="doc-corpus-marks">${marks}</p>
    <p class="doc-corpus-note">Page text is a search aid. The original file is the record.</p>
    ${body}
    <dl class="doc-corpus-cite">
      <div><dt>Cite this page</dt><dd><code data-corpus-citation>${esc(citation)}</code></dd></div>
      <div><dt>Stable link</dt><dd><a href="${esc(permalink)}" data-corpus-permalink>${esc(permalink)}</a></dd></div>
      ${approved && page.text_sha256 ? `<div><dt>Text SHA-256</dt><dd><code>${esc(page.text_sha256)}</code></dd></div>` : ""}
      <div><dt>Source</dt><dd>${renderOriginal(page.original)}</dd></div>
      <div><dt>Page data</dt><dd><a href="${esc(pageDataPath(releaseId, page.document_key, page.page))}">JSON for this page</a></dd></div>
    </dl>
    ${rows.length ? `<section class="doc-corpus-appearances" aria-label="Where this file appears"><h4>Appears in ${esc(count(rows.length))} ${rows.length === 1 ? "record" : "records"}</h4>${renderCivicLinks(rows)}</section>` : ""}
    <p class="doc-corpus-report">${report}</p>
  </div>`;
}

function byteLabel(bytes) {
  if (!Number.isFinite(bytes)) return "size not published";
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderFileList(files) {
  return `<ul class="doc-corpus-files">${files.map((file) => `<li data-corpus-file="${esc(file.scope)}:${esc(file.key ?? "")}:${esc(file.format)}">
      <a href="${esc(file.path)}" download="${esc(file.name)}">${esc(file.scope === "complete" ? "All documents" : file.key)} (${esc(file.format)})</a>
      <span class="doc-corpus-muted">${esc(count(file.rows) ?? "?")} rows · ${esc(byteLabel(file.bytes))}</span>
      <code class="doc-corpus-sha" title="SHA-256">${esc(file.sha256)}</code>
    </li>`).join("")}</ul>`;
}

/**
 * Ready-made files of one release: everything, by family and by month. Only
 * files the release lists are linked, and only when downloads of this release
 * have not been revoked.
 */
export function renderCorpusDownloads(checksums, { state = {}, revoked = false } = {}) {
  const files = (Array.isArray(checksums?.files) ? checksums.files : []).filter((file) => (
    safeHref(file?.path)?.startsWith(DOCUMENT_CORPUS_DATA_BASE) && /^[a-f0-9]{64}$/.test(String(file.sha256 || ""))
  ));
  if (revoked) return '<p class="doc-corpus-note" data-corpus-downloads-state="revoked">Downloads of this release were withdrawn after a correction. A corrected release will list new files.</p>';
  if (!files.length) return '<p class="doc-corpus-note" data-corpus-downloads-state="none">This release lists no ready-made files.</p>';
  const cap = DOCUMENT_CORPUS_VIEW_LIMITS.listed_downloads;
  const section = (scope, heading, open) => {
    let rows = files.filter((file) => file.scope === scope);
    if (scope === "family" && state.filters?.family) rows = rows.filter((file) => file.key === state.filters.family);
    if (!rows.length) return "";
    if (scope === "month") rows = rows.toSorted((a, b) => String(b.key).localeCompare(String(a.key)));
    const shown = rows.slice(0, cap);
    const more = rows.length > shown.length ? `<p class="doc-corpus-muted">${esc(count(rows.length - shown.length))} more are in the checksum list.</p>` : "";
    return `<details class="doc-corpus-download-scope" data-corpus-download-scope="${esc(scope)}"${open ? " open" : ""}><summary>${esc(heading)} (${esc(count(rows.length / 2))})</summary>${renderFileList(shown)}${more}</details>`;
  };
  return `${section("complete", "Everything", true)}${section("family", state.filters?.family ? `Family: ${state.filters.family}` : "By family", Boolean(state.filters?.family))}${section("month", "By month", false)}
    <p class="doc-corpus-muted"><a href="${esc(`${DOCUMENT_CORPUS_DATA_BASE}releases/${esc(checksums.release_id)}/downloads/checksums.json`)}">Checksum list for this release</a></p>`;
}

/** One document's text is the filtered download with only that document in it. */
export function renderHistory(history) {
  const rows = Array.isArray(history?.releases) ? history.releases : [];
  if (!rows.length) return '<p class="doc-corpus-note" data-corpus-history-state="none">No earlier release or correction is recorded.</p>';
  return `<ol class="doc-corpus-history">${rows.map((row) => `<li data-corpus-history-row="${esc(row.release_id)}">
      <code>${esc(row.release_id)}</code>
      <span>${row.status === "current" ? "Current" : "Replaced"}</span>
      <span>${/^\d{4}-\d{2}-\d{2}/.test(String(row.published_at || "")) ? esc(String(row.published_at).slice(0, 10)) : "date not published"}</span>
      <span>${row.downloads === "revoked" ? "Downloads withdrawn after a correction" : "Downloads available"}</span>
    </li>`).join("")}</ol>`;
}

/** Top-level plain facts of the methodology file, with the whole file one link away. */
export function renderMethodology(methodology, releaseId) {
  const facts = Object.entries(methodology && typeof methodology === "object" ? methodology : {})
    .filter(([key, value]) => key !== "schema" && key !== "release_id" && (typeof value === "string" || typeof value === "number"))
    .slice(0, 12)
    .map(([key, value]) => `<div><dt>${esc(key.replaceAll("_", " "))}</dt><dd>${esc(cleanText(value, 600))}</dd></div>`)
    .join("");
  const link = `<p><a href="${esc(`${DOCUMENT_CORPUS_DATA_BASE}releases/${releaseId}/methodology.json`)}">Full method file for this release</a></p>`;
  return `${facts ? `<dl class="doc-corpus-cite">${facts}</dl>` : '<p class="doc-corpus-note">The method file has no summary fields.</p>'}${link}`;
}

export const DOCUMENT_CORPUS_STYLES = `
.doc-corpus{max-width:60rem;margin:0 auto;overflow-wrap:anywhere}
.doc-corpus h2{margin:0 0 4px}
.doc-corpus section{margin:18px 0}
.doc-corpus-form-row{display:flex;flex-wrap:wrap;gap:8px}
.doc-corpus-form-row input[type=search]{flex:1 1 14rem;min-width:0;min-height:44px;padding:8px 10px;font:inherit}
.doc-corpus button,.doc-corpus-open{min-height:44px;padding:8px 12px;font:inherit;cursor:pointer}
.doc-corpus-open{display:inline-flex;align-items:center;font-weight:700}
.doc-corpus-filters{margin-top:8px}
.doc-corpus-filter-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));gap:8px;margin-top:8px}
.doc-corpus-filter-grid label{display:flex;flex-direction:column;gap:2px;font-size:.9rem;min-width:0}
.doc-corpus-filter-grid input,.doc-corpus-filter-grid select{min-height:44px;min-width:0;max-width:100%;font:inherit;padding:6px 8px}
.doc-corpus-counts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));gap:10px;margin:0}
.doc-corpus-count{border:1px solid var(--rule,#d8d2c4);border-radius:6px;padding:8px 10px;display:flex;flex-direction:column-reverse;min-width:0}
.doc-corpus-count dt{font-size:.85rem}
.doc-corpus-count dd{margin:0;font-size:1.3rem;font-weight:700}
.doc-corpus-count dd.doc-corpus-count-note{order:-1;font-size:.78rem;font-weight:400;color:var(--muted,#5b5b5b)}
.doc-corpus-muted,.doc-corpus-note{color:var(--muted,#5b5b5b);font-size:.9rem}
.doc-corpus-mark{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid currentColor;font-size:.8rem}
.doc-corpus-mark-ocr,.doc-corpus-mark-warn{background:#f6e2b3;color:#5a3f0c}
.doc-corpus-group{border-top:1px solid var(--rule,#d8d2c4);padding:12px 0}
.doc-corpus-group h3{margin:0 0 4px;font-size:1.05rem}
.doc-corpus-facts{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0 0 6px;font-size:.88rem;color:var(--muted,#5b5b5b)}
.doc-corpus-matches{list-style:none;margin:0;padding:0}
.doc-corpus-match{padding:6px 0}
.doc-corpus-excerpt{margin:2px 0 0}
.doc-corpus-links,.doc-corpus-files,.doc-corpus-history{margin:6px 0;padding-left:1.1rem}
.doc-corpus-files li,.doc-corpus-history li{margin:6px 0;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}
.doc-corpus-sha{font-size:.72rem;word-break:break-all}
.doc-corpus-text{white-space:pre-wrap;word-break:break-word;max-height:60vh;overflow:auto;border:1px solid var(--rule,#d8d2c4);border-radius:6px;padding:10px;font-size:.92rem;margin:8px 0}
.doc-corpus-cite{margin:8px 0}
.doc-corpus-cite div{display:flex;flex-wrap:wrap;gap:2px 10px;padding:4px 0}
.doc-corpus-cite dt{font-weight:700;min-width:8rem}
.doc-corpus-cite dd{margin:0;min-width:0;word-break:break-all}
.doc-corpus-step{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0}
.doc-corpus-preview{border:2px solid var(--ink,#1b1b1b);border-radius:8px;padding:12px}
.doc-corpus-export-actions{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
.doc-corpus [hidden]{display:none!important}
`.trim();

const FILTER_LABELS = Object.freeze({
  family: "Family", agency: "Agency", source: "Source", type: "Document type",
  date_from: "Dated from", date_to: "Dated to", method: "How the text was read",
  supersession: "Version", completeness: "Text coverage",
});

function renderFilterControl(field) {
  const id = `doc-corpus-${field}`;
  if (field === "date_from" || field === "date_to") {
    return `<label for="${id}">${esc(FILTER_LABELS[field])}<input id="${id}" name="${field}" type="date"></label>`;
  }
  if (field === "method") {
    return `<label for="${id}">${esc(FILTER_LABELS[field])}<select id="${id}" name="${field}"><option value="">Either</option><option value="native">Text in the file</option><option value="ocr">Machine-read from a scan</option></select></label>`;
  }
  if (field === "supersession") {
    return `<label for="${id}">${esc(FILTER_LABELS[field])}<select id="${id}" name="${field}"><option value="">Any</option><option value="current">Current version</option><option value="superseded">Replaced by a later version</option></select></label>`;
  }
  if (field === "completeness") {
    return `<label for="${id}">${esc(FILTER_LABELS[field])}<select id="${id}" name="${field}"><option value="">Any</option><option value="complete">Every page has text</option><option value="partial">Some pages have no text</option></select></label>`;
  }
  return `<label for="${id}">${esc(FILTER_LABELS[field])}<input id="${id}" name="${field}" type="text" inputmode="latin" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="64" pattern="[a-z0-9][a-z0-9_\\-]{0,63}" title="Lowercase letters, numbers, hyphens and underscores"></label>`;
}

/**
 * The pre-rendered landing. It is complete without script: it says what the
 * collection is, names where the release's files are published and keeps the
 * other record types one link away. Script fills in the release's counts,
 * downloads and search.
 */
export function renderDocumentCorpusLanding() {
  return `<div class="doc-corpus" data-document-corpus data-build-rendered="document-corpus">
    <style data-document-corpus-style>${DOCUMENT_CORPUS_STYLES}</style>
    <header class="browse-landing-head">
      <p class="now-kicker">Data Hub</p>
      <h2 id="doc-corpus-heading" tabindex="-1">Documents</h2>
      <p>Search inside the pages of public documents. Open the page a match is on, go to its source, and download the text.</p>
    </header>
    <section data-corpus-status role="status" aria-live="polite"><p class="doc-corpus-note" data-corpus-state="loading">Checking which Documents release is being served.</p></section>
    <section data-corpus-counts aria-labelledby="doc-corpus-counts-heading" hidden><h3 id="doc-corpus-counts-heading">What this release holds</h3><div data-corpus-counts-body></div></section>
    <form class="doc-corpus-form" data-corpus-form method="get" action="${DOCUMENT_CORPUS_ROUTE}" role="search" aria-labelledby="doc-corpus-heading">
      <label for="doc-corpus-query">Words or a phrase in quotes</label>
      <div class="doc-corpus-form-row"><input id="doc-corpus-query" name="q" type="search" maxlength="240" autocomplete="off"><button type="submit">Search pages</button></div>
      <details class="doc-corpus-filters" data-corpus-filters><summary>Filters</summary>
        <div class="doc-corpus-filter-grid">${DOCUMENT_CORPUS_FILTERS.map(renderFilterControl).join("")}</div>
        <p><a href="${DOCUMENT_CORPUS_ROUTE}" data-corpus-clear>Clear search and filters</a></p>
      </details>
    </form>
    <section data-corpus-search aria-labelledby="doc-corpus-results-heading" hidden>
      <h3 id="doc-corpus-results-heading" tabindex="-1">Matching pages</h3>
      <p data-corpus-summary role="status" aria-live="polite"></p>
      <div data-corpus-results></div>
      <p data-corpus-more-row hidden><button type="button" data-corpus-more>Show more matches</button></p>
      <div class="doc-corpus-export" data-corpus-export hidden>
        <div class="doc-corpus-export-actions"><button type="button" data-corpus-export-start>Download every matching page</button></div>
        <p data-corpus-export-status role="status" aria-live="polite"></p>
        <div class="doc-corpus-export-actions" data-corpus-export-actions></div>
      </div>
    </section>
    <section class="doc-corpus-preview" data-corpus-preview aria-labelledby="doc-corpus-preview-heading" hidden></section>
    <section data-corpus-downloads aria-labelledby="doc-corpus-downloads-heading" hidden><h3 id="doc-corpus-downloads-heading">Download files</h3><div data-corpus-downloads-body></div></section>
    <section data-corpus-about aria-labelledby="doc-corpus-about-heading" hidden>
      <h3 id="doc-corpus-about-heading">About this release</h3>
      <details data-corpus-methodology><summary>Reading method</summary><div data-corpus-methodology-body></div></details>
      <details data-corpus-history><summary>Releases and corrections</summary><div data-corpus-history-body></div></details>
    </section>
    <noscript>
      <section class="doc-corpus-noscript" aria-labelledby="doc-corpus-noscript-heading">
        <h3 id="doc-corpus-noscript-heading">Without JavaScript</h3>
        <p>Page search needs JavaScript. While a release is being served, its files are published at these addresses:</p>
        <ul>
          <li><a href="${DOCUMENT_CORPUS_DATA_BASE}downloads/checksums.json">File list with checksums</a></li>
          <li><a href="${DOCUMENT_CORPUS_DATA_BASE}coverage.json">Coverage counts</a></li>
          <li><a href="${DOCUMENT_CORPUS_DATA_BASE}methodology.json">How pages are read</a></li>
          <li><a href="${DOCUMENT_CORPUS_DATA_BASE}history.json">Releases and corrections</a></li>
        </ul>
        <p><a href="/browse/">Browse other record types</a></p>
      </section>
    </noscript>
  </div>`;
}

/* ---------- Filtered download: exact, bounded, resumable ---------- */

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The hash a page's text is published under: SHA-256 of its NFC-normalized UTF-8 bytes. */
export function pageTextSha256(text) {
  return sha256Hex(String(text ?? "").normalize("NFC"));
}

export class CorpusReadError extends Error {
  constructor(reason, status = 0) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

/** A job is plain data, so it can be kept and continued after a failed read. */
export function createFilteredExportJob({ releaseId, state }) {
  return {
    schema: DOCUMENT_CORPUS_EXPORT_SCHEMA,
    release_id: releaseId,
    q: state.q || "",
    filters: { ...(state.filters || {}) },
    phase: "listing",
    cursor: null,
    expected: null,
    pages: [],
    lines: [],
    bytes: 0,
    reads: 0,
    problem: null,
  };
}

const EXPIRED_REASONS = new Set(["stale_cursor", "release_not_found", "export_revoked", "document_withdrawn", "release_changed"]);

/**
 * Continue a job until it is complete or a read fails. On failure the job
 * keeps everything already listed and written, records why it stopped, and can
 * be passed back in to continue from the same position. A stop caused by the
 * release changing is `expired`: that job can only be saved as incomplete or
 * started again on the current release.
 */
export async function advanceFilteredExport(job, io, { onProgress = () => {}, limits = DOCUMENT_CORPUS_VIEW_LIMITS } = {}) {
  job.problem = null;
  try {
    while (job.phase === "listing") {
      const result = await io.search({ q: job.q, filters: job.filters }, { cursor: job.cursor, pageSize: limits.export_page_size, fresh: true });
      job.reads += 1;
      if (result?.release_id !== job.release_id) throw new CorpusReadError("release_changed", 409);
      job.expected ??= { pages: Number(result.counts?.pages) || 0, exact: result.counts?.exact !== false };
      for (const match of flattenMatches(result.groups)) {
        if (!job.pages.some((known) => known.document_key === match.document_key && known.page === match.page)) job.pages.push(match);
      }
      if (job.pages.length > limits.export_max_pages) throw new CorpusReadError("too_many_pages");
      job.cursor = result.page?.next_cursor || null;
      if (!job.cursor) job.phase = "reading";
      onProgress(job);
    }
    while (job.phase === "reading" && job.lines.length < job.pages.length) {
      const batch = job.pages.slice(job.lines.length, job.lines.length + limits.export_read_batch);
      const rows = await Promise.all(batch.map(async (entry) => {
        const page = await io.page(job.release_id, entry.document_key, entry.page);
        if (page?.release_id !== job.release_id || page.document_key !== entry.document_key || page.page !== entry.page) {
          throw new CorpusReadError("release_changed", 409);
        }
        const approved = page.text_status === "approved" && typeof page.text === "string";
        if (approved && (await pageTextSha256(page.text)) !== page.text_sha256) throw new CorpusReadError("page_text_mismatch");
        return JSON.stringify({
          citation: pageCitationId(job.release_id, entry.document_key, entry.page),
          release_id: job.release_id,
          document_key: entry.document_key,
          page: entry.page,
          title: entry.title,
          family: page.family ?? entry.family,
          matched_text_methods: entry.methods,
          text_status: approved ? "approved" : "blocked",
          text: approved ? page.text : null,
          text_sha256: approved ? page.text_sha256 : null,
          original: page.original ?? { access: "withheld" },
        });
      }));
      job.reads += batch.length;
      for (const row of rows) {
        job.lines.push(row);
        job.bytes += row.length + 1;
      }
      if (job.bytes > limits.export_max_bytes) throw new CorpusReadError("too_large");
      onProgress(job);
    }
    if (job.phase === "reading") job.phase = "complete";
  } catch (error) {
    const reason = error instanceof CorpusReadError ? error.reason : "network";
    job.problem = {
      reason,
      expired: EXPIRED_REASONS.has(reason),
      resumable: !EXPIRED_REASONS.has(reason) && reason !== "too_many_pages" && reason !== "too_large",
    };
  }
  return job;
}

/** Whether the written rows are exactly the pages the search counted. */
export function filteredExportIsComplete(job) {
  return job.phase === "complete"
    && job.lines.length === job.pages.length
    && Boolean(job.expected?.exact)
    && job.expected.pages === job.pages.length;
}

/**
 * Turn a job into a file. The first line is a header that states the release,
 * the request, the expected and written page counts, whether the file is
 * complete and the SHA-256 of the rows that follow. An incomplete file says so
 * in its name and its header.
 */
export async function finishFilteredExport(job) {
  const complete = filteredExportIsComplete(job);
  const body = job.lines.length ? `${job.lines.join("\n")}\n` : "";
  const rowsSha256 = await sha256Hex(body);
  const requestDigest = (await sha256Hex(JSON.stringify([job.release_id, job.q, job.filters]))).slice(0, 12);
  const header = {
    schema: DOCUMENT_CORPUS_EXPORT_SCHEMA,
    complete,
    release_id: job.release_id,
    query: job.q,
    filters: job.filters,
    expected_pages: job.expected?.pages ?? null,
    expected_count_exact: job.expected?.exact ?? null,
    listed_pages: job.pages.length,
    written_pages: job.lines.length,
    rows_sha256: rowsSha256,
    ...(complete ? {} : { incomplete_reason: job.problem?.reason || (job.phase !== "complete" ? "stopped_early" : "count_difference") }),
    text_use: "Page text is a search aid. Text marked ocr was read from an image by software and was not checked by a person.",
  };
  return {
    complete,
    filename: `cityscroll-documents-${job.release_id}-matches-${requestDigest}${complete ? "" : ".INCOMPLETE"}.jsonl`,
    text: `${JSON.stringify(header)}\n${body}`,
    header,
  };
}

export function exportProblemMessage(problem) {
  if (!problem) return "";
  if (problem.expired) return "The Documents release changed before this download finished, so it cannot be completed. Start again to use the current release, or save what was read as an incomplete file.";
  if (problem.reason === "too_many_pages") return `This search matches more than ${count(DOCUMENT_CORPUS_VIEW_LIMITS.export_max_pages)} pages. Narrow it with a filter, or use a family, month or complete file below.`;
  if (problem.reason === "too_large") return "This download is too large to build in the browser. Narrow it with a filter, or use a family, month or complete file below.";
  if (problem.reason === "page_text_mismatch") return "A page did not match its published checksum, so the download stopped. Try again, or save what was read as an incomplete file.";
  return "A read failed before the download finished. Resume to continue from where it stopped, or save what was read as an incomplete file.";
}

/* ---------- Browser controller ---------- */

function apiOrigin(runtime) {
  return String(runtime.CROL_API_ORIGIN || "https://api.cityscroll.org").replace(/\/$/, "");
}

/** Reads bound to one fetch implementation. Every failure is a CorpusReadError with a public reason. */
export function createCorpusIo({ fetchImpl = globalThis.fetch, runtime = globalThis } = {}) {
  async function readJson(url, { fresh = false } = {}) {
    let response;
    try {
      // A fresh read skips the browser's copy, so an answer cached before a release change is never reused.
      response = await fetchImpl(url, { headers: { Accept: "application/json" }, ...(fresh ? { cache: "reload" } : {}) });
    } catch {
      throw new CorpusReadError("network");
    }
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok) throw new CorpusReadError(cleanText(body?.reason || body?.error, 60) || "unavailable", response.status);
    if (!body || typeof body !== "object") throw new CorpusReadError("unavailable", response.status);
    return body;
  }
  return {
    status: () => readJson(`${DOCUMENT_CORPUS_DATA_BASE}status.json`),
    release: (releaseId, name) => readJson(`${DOCUMENT_CORPUS_DATA_BASE}releases/${releaseId}/${name}`),
    history: () => readJson(`${DOCUMENT_CORPUS_DATA_BASE}history.json`),
    search: (state, options = {}) => readJson(`${apiOrigin(runtime)}${searchRequestPath(state, options)}`, { fresh: options.fresh === true }),
    page: (releaseId, documentKey, page) => readJson(pageDataPath(releaseId, documentKey, page)),
    observations: (releaseId, documentKey) => readJson(observationsDataPath(releaseId, documentKey)),
  };
}

export function mountDocumentCorpus(root, { runtime = globalThis, io = createCorpusIo({ runtime }) } = {}) {
  const doc = root.ownerDocument;
  const $ = (selector) => root.querySelector(selector);
  const view = {
    state: parseCorpusState(runtime.location.search),
    status: null,
    history: null,
    groups: [],
    result: null,
    nextCursor: null,
    opener: null,
    job: null,
    fileUrl: null,
    searchSeq: 0,
  };

  function setStatus(html) { $("[data-corpus-status]").innerHTML = html; }

  function fillForm() {
    const form = $("[data-corpus-form]");
    form.elements.q.value = view.state.q;
    for (const field of DOCUMENT_CORPUS_FILTERS) form.elements[field].value = view.state.filters[field] || "";
    if (Object.keys(view.state.filters).length) $("[data-corpus-filters]").open = true;
  }

  function readForm() {
    const form = $("[data-corpus-form]");
    const params = new URLSearchParams();
    params.set("q", form.elements.q.value);
    for (const field of DOCUMENT_CORPUS_FILTERS) params.set(field, form.elements[field].value);
    return parseCorpusState(params);
  }

  function retryButton(action) {
    return `<button type="button" data-corpus-retry="${esc(action)}">Try again</button>`;
  }

  const noRelease = '<p data-corpus-state="no_release">No Documents release is being served yet, so there is nothing to search or download here.</p><p><a href="/browse/">Browse other record types</a></p>';

  async function loadRelease() {
    setStatus('<p class="doc-corpus-note" data-corpus-state="loading">Checking which Documents release is being served.</p>');
    try {
      view.status = await io.status();
    } catch (error) {
      view.status = null;
      const none = error.status === 404;
      setStatus(none
        ? noRelease
        : `<p data-corpus-state="unavailable">The Documents release could not be read just now.</p><p>${retryButton("release")}</p>`);
      return false;
    }
    if (view.status.state === "no_release") {
      view.status = null;
      setStatus(noRelease);
      return false;
    }
    const releaseId = view.status.release_id;
    const [coverage, checksums, methodology, history] = await Promise.allSettled([
      io.release(releaseId, "coverage.json"),
      io.release(releaseId, "downloads/checksums.json"),
      io.release(releaseId, "methodology.json"),
      io.history(),
    ]);
    view.history = history.status === "fulfilled" ? history.value : null;
    setStatus(renderCorpusVintage(view.status, view.history));
    const unread = (what) => `<p class="doc-corpus-note" data-corpus-part-state="unavailable">${esc(what)} could not be read just now.</p><p>${retryButton("release")}</p>`;
    $("[data-corpus-counts-body]").innerHTML = coverage.status === "fulfilled" ? renderCorpusCounts(coverage.value) : unread("The counts for this release");
    $("[data-corpus-counts]").hidden = false;
    const row = (view.history?.releases || []).find((item) => item.release_id === releaseId);
    $("[data-corpus-downloads-body]").innerHTML = checksums.status === "fulfilled"
      ? renderCorpusDownloads(checksums.value, { state: view.state, revoked: row?.downloads === "revoked" })
      : unread("The file list for this release");
    $("[data-corpus-downloads]").hidden = false;
    $("[data-corpus-methodology-body]").innerHTML = methodology.status === "fulfilled" ? renderMethodology(methodology.value, releaseId) : unread("The method file");
    $("[data-corpus-history-body]").innerHTML = view.history ? renderHistory(view.history) : unread("The release list");
    $("[data-corpus-about]").hidden = false;
    return true;
  }

  function renderSearch() {
    const shown = flattenMatches(view.groups).length;
    $("[data-corpus-summary]").textContent = resultSummary(view.result, shown);
    $("[data-corpus-results]").innerHTML = renderResultGroups(view.groups, { releaseId: view.result.release_id, state: view.state });
    $("[data-corpus-more-row]").hidden = !view.nextCursor;
    $("[data-corpus-export]").hidden = !shown;
    $("[data-corpus-export-start]").textContent = `Download every matching page (${view.result.counts?.exact === false ? "at least " : ""}${count(view.result.counts?.pages || 0)})`;
  }

  function mergeGroups(groups) {
    for (const group of groups) {
      const last = view.groups.at(-1);
      if (last && last.document_key === group.document_key) last.pages.push(...group.pages);
      else view.groups.push({ ...group, pages: [...group.pages] });
    }
  }

  async function runSearch({ more = false, fresh = false } = {}) {
    const section = $("[data-corpus-search]");
    if (!view.state.q) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    const seq = ++view.searchSeq;
    const summary = $("[data-corpus-summary]");
    if (!more) {
      view.groups = [];
      view.nextCursor = null;
      resetExport();
      $("[data-corpus-results]").innerHTML = "";
      $("[data-corpus-more-row]").hidden = true;
      $("[data-corpus-export]").hidden = true;
    }
    summary.textContent = more ? "Loading more matches." : "Searching pages.";
    try {
      const result = await io.search(view.state, { cursor: more ? view.nextCursor : null, fresh });
      if (seq !== view.searchSeq) return;
      view.result = result;
      view.nextCursor = result.page?.next_cursor || null;
      mergeGroups(result.groups || []);
      renderSearch();
      if (more) root.querySelector(`[data-corpus-group="${result.groups?.[0]?.document_key}"] [data-corpus-open]`)?.focus();
    } catch (error) {
      if (seq !== view.searchSeq) return;
      const refused = error.status === 400 || error.status === 409;
      summary.innerHTML = `${esc(refusalMessage(error.reason))} ${refused ? "" : retryButton(more ? "more" : "search")}`;
      summary.dataset.corpusSearchState = refused ? "refused" : "unavailable";
      return;
    }
    delete summary.dataset.corpusSearchState;
  }

  function matchIndex(documentKey, page) {
    return flattenMatches(view.groups).findIndex((match) => match.document_key === documentKey && match.page === page);
  }

  async function showPage() {
    const panel = $("[data-corpus-preview]");
    const { release, doc: documentKey, page } = view.state;
    if (!release || !documentKey || !page) {
      panel.hidden = true;
      panel.innerHTML = "";
      return;
    }
    panel.hidden = false;
    panel.innerHTML = `<p role="status">Opening page ${esc(page)}.</p>`;
    const matches = flattenMatches(view.groups);
    const index = matchIndex(documentKey, page);
    const match = index >= 0 ? matches[index] : null;
    try {
      const [body, observations] = await Promise.all([
        io.page(release, documentKey, page),
        io.observations(release, documentKey).catch(() => null),
      ]);
      if (view.state.doc !== documentKey || view.state.page !== page) return;
      panel.innerHTML = renderPagePreview({
        page: body,
        observations,
        state: view.state,
        methods: match?.methods || [],
        title: match?.title,
        position: match ? { index, total: matches.length } : null,
      });
    } catch (error) {
      const gone = error.status === 404 || error.status === 410;
      panel.innerHTML = `<div class="doc-corpus-preview-inner" data-corpus-page-state="${gone ? "gone" : "unavailable"}">
        <p><button type="button" class="doc-corpus-back" data-corpus-back>Back to results</button></p>
        <h3 id="doc-corpus-preview-heading" tabindex="-1">Page ${esc(page)}</h3>
        <p>${gone
          ? (error.reason === "document_withdrawn" ? "This document was withdrawn after a correction." : "This page is not in that release.")
          : "This page could not be read just now."}</p>
        ${gone ? "" : `<p>${retryButton("page")}</p>`}
      </div>`;
    }
    panel.querySelector("#doc-corpus-preview-heading")?.focus();
    if (panel.querySelector("[data-corpus-report]")) import("./report_issue.mjs").catch(() => {});
  }

  function openPage(documentKey, page, { push = true } = {}) {
    const releaseId = view.result?.release_id || view.status?.release_id;
    if (!releaseId) return;
    view.state = { ...view.state, release: releaseId, doc: documentKey, page };
    if (push) runtime.history.pushState({ corpus: true }, "", corpusStateHref(view.state));
    return showPage();
  }

  function closePage({ push = true } = {}) {
    const { doc: documentKey, page } = view.state;
    view.state = { ...view.state, release: null, doc: null, page: null };
    if (push) runtime.history.pushState({ corpus: true }, "", corpusStateHref(view.state));
    showPage();
    const origin = root.querySelector(`[data-corpus-open][data-doc="${documentKey}"][data-page="${page}"]`)
      || $("#doc-corpus-results-heading");
    if (origin && !$("[data-corpus-search]").hidden) origin.focus();
    else $("#doc-corpus-heading").focus();
  }

  function resetExport() {
    view.job = null;
    if (view.fileUrl) runtime.URL.revokeObjectURL(view.fileUrl);
    view.fileUrl = null;
    $("[data-corpus-export-status]").textContent = "";
    $("[data-corpus-export-actions]").innerHTML = "";
  }

  async function offerFile() {
    const file = await finishFilteredExport(view.job);
    if (view.fileUrl) runtime.URL.revokeObjectURL(view.fileUrl);
    view.fileUrl = runtime.URL.createObjectURL(new runtime.Blob([file.text], { type: "application/x-ndjson" }));
    const label = file.complete
      ? `Save the file (${count(file.header.written_pages)} pages)`
      : `Save an incomplete file (${count(file.header.written_pages)} of ${count(file.header.expected_pages ?? file.header.listed_pages)} pages)`;
    return `<a href="${esc(view.fileUrl)}" download="${esc(file.filename)}" data-corpus-export-file="${file.complete ? "complete" : "incomplete"}" data-corpus-export-sha256="${esc(file.header.rows_sha256)}">${esc(label)}</a>
      <code class="doc-corpus-sha" title="SHA-256 of the rows">${esc(file.header.rows_sha256)}</code>`;
  }

  async function runExport({ restart = false } = {}) {
    const status = $("[data-corpus-export-status]");
    const actions = $("[data-corpus-export-actions]");
    if (restart || !view.job) {
      resetExport();
      const releaseId = view.status?.release_id || view.result?.release_id;
      view.job = createFilteredExportJob({ releaseId: restart ? releaseId : (view.result?.release_id || releaseId), state: view.state });
    }
    actions.innerHTML = "";
    $("[data-corpus-export-start]").disabled = true;
    const job = view.job;
    await advanceFilteredExport(job, io, {
      onProgress: (current) => {
        status.textContent = current.phase === "listing"
          ? `Listing matching pages: ${count(current.pages.length)} so far.`
          : `Reading pages: ${count(current.lines.length)} of ${count(current.pages.length)}.`;
      },
    });
    if (view.job !== job) return;
    $("[data-corpus-export-start]").disabled = false;
    status.dataset.corpusExportState = job.problem ? (job.problem.expired ? "expired" : "stopped") : (filteredExportIsComplete(job) ? "complete" : "different");
    if (job.problem) {
      status.textContent = exportProblemMessage(job.problem);
      actions.innerHTML = `${job.problem.resumable ? '<button type="button" data-corpus-export-resume>Resume</button>' : ""}
        ${job.problem.expired ? '<button type="button" data-corpus-export-restart>Restart download</button>' : ""}
        ${job.lines.length ? await offerFile() : ""}`;
      return;
    }
    status.textContent = filteredExportIsComplete(job)
      ? `Ready: ${count(job.lines.length)} pages from release ${job.release_id}, the same number the search counted.`
      : `Read ${count(job.lines.length)} pages, but the search counted ${job.expected?.exact ? "" : "at least "}${count(job.expected?.pages ?? 0)}. The file is marked incomplete.`;
    actions.innerHTML = await offerFile();
    actions.querySelector("a")?.focus();
  }

  async function applyState({ search = true } = {}) {
    fillForm();
    if (view.state.rejected.length) {
      $("[data-corpus-summary]").textContent = "Part of that link was not valid and was ignored.";
    }
    if (search) await runSearch();
    await showPage();
  }

  root.addEventListener("submit", (event) => {
    if (!event.target.matches("[data-corpus-form]")) return;
    event.preventDefault();
    view.state = readForm();
    runtime.history.pushState({ corpus: true }, "", corpusStateHref(view.state));
    applyState().then(() => $("#doc-corpus-results-heading")?.focus());
  });

  root.addEventListener("click", (event) => {
    const target = event.target.closest("button, a");
    if (!target || !root.contains(target)) return;
    if (target.matches("[data-corpus-open]")) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      openPage(target.dataset.doc, Number(target.dataset.page));
    } else if (target.matches("[data-corpus-back]")) {
      closePage();
    } else if (target.matches("[data-corpus-step]")) {
      const matches = flattenMatches(view.groups);
      const next = matches[matchIndex(view.state.doc, view.state.page) + Number(target.dataset.corpusStep)];
      if (next) openPage(next.document_key, next.page);
    } else if (target.matches("[data-corpus-more]")) {
      runSearch({ more: true });
    } else if (target.matches("[data-corpus-export-start]")) {
      runExport({ restart: true });
    } else if (target.matches("[data-corpus-export-resume]")) {
      runExport();
    } else if (target.matches("[data-corpus-export-restart]")) {
      loadRelease().then((ok) => ok && runSearch({ fresh: true })).then(() => runExport({ restart: true }));
    } else if (target.matches("[data-corpus-retry]")) {
      const action = target.dataset.corpusRetry;
      if (action === "release") start();
      else if (action === "page") showPage();
      else runSearch({ more: action === "more", fresh: true });
    }
  });

  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && view.state.doc && !$("[data-corpus-preview]").hidden) closePage();
  });

  runtime.addEventListener("popstate", () => {
    const previous = view.state;
    view.state = parseCorpusState(runtime.location.search);
    const sameSearch = corpusStateQuery(previous, { withPage: false }) === corpusStateQuery(view.state, { withPage: false });
    if (previous.doc && !view.state.doc && sameSearch) {
      view.state = { ...view.state, doc: previous.doc, page: previous.page };
      closePage({ push: false });
      return;
    }
    applyState({ search: !sameSearch });
  });

  async function start() {
    fillForm();
    if (await loadRelease()) await applyState();
    root.dataset.corpusReady = "true";
  }

  return { start, view };
}

if (typeof document !== "undefined") {
  const boot = () => {
    const root = document.querySelector("[data-document-corpus]");
    if (root && !root.dataset.corpusMounted) {
      root.dataset.corpusMounted = "true";
      mountDocumentCorpus(root).start();
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
}
