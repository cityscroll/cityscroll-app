/**
 * A complete Documents release held in memory, answered by the real read
 * contracts: `handleDocumentCorpusRequest` over an object store and
 * `handleDocumentPageSearch` over a SQLite full-text index.
 *
 * Fixture data, not live data. Two documents come from the document-reader
 * conformance cases (`text-pdf`, `mixed-pdf-with-ocr-on`); a third is a
 * generated register long enough that one search spans several result pages.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

import { objectKeyForHash, receiptKeyFor } from "../../worker/src/lib/data_plane_manifest.mjs";
import {
  DOCUMENT_CORPUS_CENSUS_SCHEMA,
  DOCUMENT_CORPUS_HEAD_KEY,
  DOCUMENT_CORPUS_HEAD_SCHEMA,
  DOCUMENT_CORPUS_INDEX_SCHEMA,
  DOCUMENT_CORPUS_NAMESPACE,
  DOCUMENT_CORPUS_RECEIPT_GROUP,
  DOCUMENT_CORPUS_RECEIPT_SCHEMA,
  DOCUMENT_CORPUS_RELEASE_SCHEMA,
  DOCUMENT_CORPUS_SHARD_SCHEMA,
  createDocumentCorpusReader,
  handleDocumentCorpusRequest,
} from "../../worker/src/lib/document_corpus.mjs";
import { DOCUMENT_PAGE_SEARCH_DDL, handleDocumentPageSearch } from "../../worker/src/lib/document_page_search.mjs";

export const CONFORMANCE_CASE_IDS = Object.freeze(["text-pdf", "mixed-pdf-with-ocr-on"]);
export const REGISTER_PAGES = 132;
export const REGISTER_UNREAD_PAGES = Object.freeze([65, 66]);
const CASES_URL = new URL("../fixtures/document-reader-conformance/cases.json", import.meta.url);
const CASES_BYTES = readFileSync(CASES_URL);
const CASES = JSON.parse(CASES_BYTES.toString("utf8"));

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const textSha = (text) => sha256(Buffer.from(String(text).normalize("NFC"), "utf8"));

/** The digest of the conformance input every fixture release is measured against. */
export const CONFORMANCE_INPUT_DIGEST = sha256(CASES_BYTES);

function conformanceDocument(caseId, extra) {
  const entry = CASES.cases.find((item) => item.id === caseId);
  const file = CASES.documents[entry.document];
  return {
    key: file.sha256,
    title: `Conformance case ${caseId}`,
    pages: entry.expect.pages.map((page) => ({
      page: page.page_number,
      method: page.methods[0] === "ocr" ? "ocr" : "native",
      text: page.words.join(" "),
    })),
    ...extra,
  };
}

/** The three fixture documents with where each appears. */
export function fixtureDocuments() {
  const register = {
    key: sha256("generated register fixture"),
    title: "Generated register (fixture)",
    family: "registers",
    agency: "records",
    source: "generated",
    type: "register",
    date: "2026-11-02",
    completeness: "partial",
    original: { access: "withheld" },
    appearances: [{ ref: "register:fixture", family: "registers", href: "/browse/", label: "Generated register record" }],
    pages: [],
  };
  for (let page = 1; page <= REGISTER_PAGES; page += 1) {
    if (REGISTER_UNREAD_PAGES.includes(page)) register.pages.push({ page, method: null, text: null });
    else register.pages.push({ page, method: "native", text: `REGISTER CONFORMANCE ENTRY ${page} of ${REGISTER_PAGES}` });
  }
  return [
    conformanceDocument("text-pdf", {
      family: "notices",
      agency: "parks",
      source: "city-record",
      type: "notice",
      date: "2026-10-05",
      completeness: "complete",
      original: { access: "official_link", url: "https://example.org/originals/text-two-pages.pdf" },
      appearances: [
        { ref: "notice:20261005001", family: "notices", href: "/notices/20261005001", label: "Notice 20261005001" },
        { ref: "notice:20261005002", family: "notices", href: "/notices/20261005002", label: "Notice 20261005002" },
      ],
    }),
    conformanceDocument("mixed-pdf-with-ocr-on", {
      family: "meetings",
      agency: "planning",
      source: "city-record",
      type: "agenda",
      date: "2026-10-19",
      completeness: "complete",
      original: { access: "approved_manifest", manifest_path: "data/documents/downloads/checksums.json" },
      appearances: [
        { ref: "meeting:fixture:1", family: "meetings", href: "/browse/meetings/", label: "Planning meeting agenda" },
        { ref: "meeting:fixture:2", family: "meetings", href: null, label: "Earlier posting with no page here" },
      ],
    }),
    register,
  ].toSorted((a, b) => (a.key < b.key ? -1 : 1));
}

/** Counts measured from the fixture documents themselves. */
export function fixtureCounts(documents = fixtureDocuments()) {
  const pages = documents.flatMap((document) => document.pages);
  return {
    files: documents.length,
    appearances: documents.reduce((sum, document) => sum + document.appearances.length, 0),
    pages: pages.length,
    ocr_pages: pages.filter((page) => page.method === "ocr").length,
    unread_pages: pages.filter((page) => page.method == null).length,
    preserved_files: documents.filter((document) => document.original.access !== "withheld").length,
  };
}

function createBucket() {
  const objects = new Map();
  const view = (bytes, range) => {
    const slice = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
    return {
      size: bytes.length,
      body: new Blob([slice]).stream(),
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      json: async () => JSON.parse(slice.toString("utf8")),
    };
  };
  return {
    objects,
    put(key, value) { objects.set(key, Buffer.isBuffer(value) ? value : Buffer.from(value)); },
    async get(key, options) { return objects.has(key) ? view(objects.get(key), options?.range) : null; },
    async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null; },
  };
}

function createDatabase() {
  const db = new DatabaseSync(":memory:");
  for (const statement of DOCUMENT_PAGE_SEARCH_DDL) db.exec(statement);
  const run = (sql, args) => db.prepare(sql).all(...args);
  return {
    sqlite: db,
    prepare(sql) {
      const bound = (args) => ({
        all: async () => { const results = run(sql, args); return { results, meta: { rows_read: results.length } }; },
        first: async () => run(sql, args)[0] ?? null,
      });
      return { ...bound([]), bind: (...args) => bound(args) };
    },
  };
}

/**
 * Publish releases and answer requests. `controls` lets a test turn on one
 * stated failure at a time.
 */
export function createCorpusFixture() {
  const bucket = createBucket();
  const DB = createDatabase();
  const env = { DATA_PLANE: bucket, DB };
  const reader = createDocumentCorpusReader({ ttlMs: 0 });
  const documents = fixtureDocuments();
  const controls = { searchDown: false, failPageReads: 0, expireAfterSearches: null, corruptPage: null };
  const published = [];
  let nextRowId = 1;
  let searches = 0;

  function putObject(value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const digest = sha256(bytes);
    bucket.put(objectKeyForHash(digest), bytes);
    return { sha256: digest, bytes: bytes.length };
  }

  function exportPair(scope, key, rows) {
    const jsonl = rows.map((row) => JSON.stringify(row)).join("\n");
    const digests = { rows: rows.length, public_key_digest: sha256(rows.map((row) => row.citation).join("\n")), text_digest: sha256(jsonl) };
    return [
      { scope, key, format: "parquet", ...putObject(Buffer.from(`PAR1 fixture stand-in\n${jsonl}`)), ...digests },
      { scope, key, format: "jsonl.gz", ...putObject(gzipSync(jsonl)), ...digests },
    ].map((entry) => (key == null ? (delete entry.key, entry) : entry));
  }

  function publish(releaseId, { publishedAt = "2026-12-20T00:00:00Z", index = true } = {}) {
    const pageShards = {};
    const observationShards = {};
    const exportRows = [];
    for (const document of documents) {
      const prefix = document.key.slice(0, 2);
      const pages = (pageShards[prefix] ??= {});
      (observationShards[prefix] ??= {})[document.key] = document.appearances;
      for (const page of document.pages) {
        const approved = page.text != null;
        pages[`${document.key}/${page.page}`] = {
          family: document.family,
          text_status: approved ? "approved" : "unread",
          ...(approved ? { text: page.text, text_sha256: textSha(page.text) } : {}),
          original: document.original,
        };
        if (!approved) continue;
        exportRows.push({ citation: `documents:${releaseId}:${document.key}:p${page.page}`, family: document.family, month: document.date.slice(0, 7), text: page.text });
        if (index) {
          DB.sqlite.prepare(
            "INSERT INTO document_page_search_pages (row_id, release_id, document_key, page, text_method, family, agency, source, document_type, document_date, superseded, completeness, text_sha256, title, observations_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          ).run(nextRowId, releaseId, document.key, page.page, page.method, document.family, document.agency, document.source, document.type, document.date, 0, document.completeness, textSha(page.text), document.title, JSON.stringify(document.appearances));
          DB.sqlite.prepare("INSERT INTO document_page_search_fts (rowid, page_text) VALUES (?, ?)").run(nextRowId, page.text);
          nextRowId += 1;
        }
      }
    }
    const shardRefs = (shards, field) => Object.fromEntries(Object.entries(shards).map(([prefix, body]) => [
      prefix, putObject({ schema: DOCUMENT_CORPUS_SHARD_SCHEMA, release_id: releaseId, [field]: body }),
    ]));
    const indexRef = putObject({
      schema: DOCUMENT_CORPUS_INDEX_SCHEMA,
      release_id: releaseId,
      shard_prefix_length: 2,
      page_shards: shardRefs(pageShards, "pages"),
      observation_shards: shardRefs(observationShards, "observations"),
    });
    const families = [...new Set(documents.map((document) => document.family))].toSorted();
    const months = [...new Set(exportRows.map((row) => row.month))].toSorted();
    const manifest = {
      schema: DOCUMENT_CORPUS_RELEASE_SCHEMA,
      release_id: releaseId,
      withdrawal_generation: 0,
      census: { schema: DOCUMENT_CORPUS_CENSUS_SCHEMA, input_digest: CONFORMANCE_INPUT_DIGEST },
      index: indexRef,
      documents: {
        coverage: putObject({ schema: "cityscroll.document_corpus_coverage.v1", release_id: releaseId, counts: fixtureCounts(documents) }),
        methodology: putObject({
          schema: "cityscroll.document_corpus_methodology.v1",
          release_id: releaseId,
          text_in_file: "Text a file carries is taken as published.",
          machine_read: "Scanned pages are read by software before a release is built. They are not checked by a person.",
        }),
      },
      exports: [
        ...exportPair("complete", null, exportRows),
        ...families.flatMap((family) => exportPair("family", family, exportRows.filter((row) => row.family === family))),
        ...months.flatMap((month) => exportPair("month", month, exportRows.filter((row) => row.month === month))),
      ],
    };
    const manifestRef = putObject(manifest);
    for (const [kind, extra] of [["corpus-release", { manifest_sha256: manifestRef.sha256 }], ["corpus-index", { index_sha256: indexRef.sha256 }]]) {
      bucket.put(receiptKeyFor(DOCUMENT_CORPUS_RECEIPT_GROUP, `${kind}-${releaseId}`), JSON.stringify({
        schema: DOCUMENT_CORPUS_RECEIPT_SCHEMA, kind, status: "passed", release_id: releaseId, census_input_digest: CONFORMANCE_INPUT_DIGEST, ...extra,
      }));
    }
    if (index) {
      DB.sqlite.prepare("DELETE FROM document_page_search_index").run();
      DB.sqlite.prepare(
        "INSERT INTO document_page_search_index (release_id, index_sha256, census_input_digest, indexed_rows, indexed_pages, as_of) VALUES (?,?,?,?,?,?)",
      ).run(releaseId, indexRef.sha256, CONFORMANCE_INPUT_DIGEST, exportRows.length, exportRows.length, publishedAt);
    }
    published.unshift({ release_id: releaseId, manifest_sha256: manifestRef.sha256, withdrawal_generation: 0, published_at: publishedAt });
    writeHead();
    return manifest;
  }

  function writeHead(extra = {}) {
    const [current, previous] = published;
    bucket.put(DOCUMENT_CORPUS_HEAD_KEY, JSON.stringify({
      schema: DOCUMENT_CORPUS_HEAD_SCHEMA,
      release_id: current.release_id,
      manifest_sha256: current.manifest_sha256,
      withdrawal_generation: 0,
      previous: previous ? { release_id: previous.release_id, manifest_sha256: previous.manifest_sha256 } : null,
      history: published,
      ...extra,
    }));
  }

  /** Answer one request the way the deployed reads would, or null for a path this fixture does not own. */
  async function handle(request) {
    const url = new URL(request.url);
    if (url.pathname === "/documents/search") {
      if (controls.searchDown) return Response.json({ ok: false, reason: "documents_unavailable" }, { status: 503 });
      searches += 1;
      if (controls.expireAfterSearches != null && searches > controls.expireAfterSearches) {
        controls.expireAfterSearches = null;
        publish(`fixture-${published.length + 1}`, { publishedAt: "2026-12-22T00:00:00Z" });
      }
      return handleDocumentPageSearch(request, env, { reader });
    }
    const servedPath = url.pathname.replace(/^\//, "");
    if (!servedPath.startsWith(DOCUMENT_CORPUS_NAMESPACE)) return null;
    if (/\/pages\//.test(servedPath)) {
      if (controls.failPageReads > 0) {
        controls.failPageReads -= 1;
        return Response.json({ error: "documents_object_unavailable" }, { status: 503 });
      }
      const response = await handleDocumentCorpusRequest(request, env, servedPath, { reader });
      if (controls.corruptPage && response?.ok && servedPath.endsWith(controls.corruptPage)) {
        const body = await response.json();
        return Response.json({ ...body, text: `${body.text} altered` });
      }
      return response ?? Response.json({ error: "not_found" }, { status: 404 });
    }
    return (await handleDocumentCorpusRequest(request, env, servedPath, { reader })) ?? Response.json({ error: "not_found" }, { status: 404 });
  }

  return {
    env, bucket, reader, controls, documents, published, publish, writeHead, handle,
    resetSearchCount() { searches = 0; },
    /** A fetch for the view's reads: relative data paths and the search path on any origin. */
    fetch: (input, init) => handle(new Request(new URL(String(input), "https://fixture.invalid"), init)),
  };
}
