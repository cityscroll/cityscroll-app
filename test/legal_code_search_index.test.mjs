import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildKeywordSearchIndexShardArtifacts,
  writeKeywordSearchIndexShardArtifacts,
} from "../site/keyword_search_index_shards.mjs";
import {
  LEGAL_CODE_FAMILY,
  legalCodeSearchIndex,
  readCommittedLegalCodeIndex,
  readServedLegalCodeProjection,
} from "../tools/build_legal_code_search_index.mjs";
import fixture from "./fixtures/legal_code/search.fixture.json" with { type: "json" };

// The fixture is an excerpt that keeps the full release's count.
const projection = { ...fixture, indexed_count: fixture.documents.length };

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = join(ROOT, "tools/build_legal_code_search_index.mjs");

test("the committed Administrative Code index passes its receipts and covers the whole code", () => {
  assert.match(execFileSync(process.execPath, [TOOL, "--check"], { encoding: "utf8" }), /provisions from release /);
  const family = readCommittedLegalCodeIndex().families[LEGAL_CODE_FAMILY];
  assert.equal(family.indexed_count, family.documents.length);
  assert.ok(family.documents.length > 8_000);
  assert.ok(family.documents.some((document) => document.object_ref === "nyc-administrative-code:16-120"));
});

const release = { dataset_id: "legal-code", release_id: "20261130T092718Z-a4c65cea2763", sha256: "a".repeat(64) };

function served(body, headers = {}) {
  const bytes = Buffer.from(body);
  const etag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
  return async () => new Response(bytes, { headers: { etag, "x-cityscroll-data-release": `legal-code@${release.release_id}`, ...headers } });
}

test("the index is built only from bytes a published release owns, and records them", async () => {
  const body = JSON.stringify(projection);
  const read = await readServedLegalCodeProjection({ fetchImpl: served(body) });
  assert.equal(read.release.release_id, release.release_id);
  assert.equal(read.release.sha256, createHash("sha256").update(body).digest("hex"));
  assert.deepEqual(legalCodeSearchIndex(read).build_receipt.source_release, read.release);

  const refuse = (fetchImpl, reason) => assert.rejects(readServedLegalCodeProjection({ fetchImpl }), reason);
  await refuse(served(body, { "x-cityscroll-data-release": "" }), /no published release/);
  await refuse(served(body, { "x-cityscroll-data-release": `other@${release.release_id}` }), /no published release/);
  await refuse(served(body, { etag: `"${"b".repeat(64)}"` }), /do not match their digest/);
  await refuse(async () => new Response("", { status: 503 }), /503/);
});

test("a committed shard that names no release fails the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "legal-code-index-"));
  try {
    const index = legalCodeSearchIndex({ projection, release });
    writeKeywordSearchIndexShardArtifacts(buildKeywordSearchIndexShardArtifacts(index), dir);
    assert.equal(readCommittedLegalCodeIndex(dir).families[LEGAL_CODE_FAMILY].indexed_count, projection.documents.length);
    writeKeywordSearchIndexShardArtifacts(buildKeywordSearchIndexShardArtifacts({ ...index, build_receipt: {} }), dir);
    assert.throws(() => readCommittedLegalCodeIndex(dir), /names no published release/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty, miscounted, or repeated projection is refused", () => {
  const build = (changes) => () => legalCodeSearchIndex({ projection: { ...projection, ...changes }, release });
  assert.throws(build({ documents: [], indexed_count: 0 }), /empty/);
  assert.throws(build({ indexed_count: projection.documents.length + 1 }), /count/);
  assert.throws(build({
    indexed_count: projection.documents.length + 1,
    documents: [...projection.documents, projection.documents[0]],
  }), /twice/);
});

test("the search tables find a provision by its words and by its citation", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "worker/migrations/0048_legal_code_search.sql"), "utf8"));
  db.prepare("INSERT INTO legal_code_search_families VALUES (?, ?, ?, ?)").run(LEGAL_CODE_FAMILY, "source", "2026-08-24", 1);
  const document = projection.documents.find((row) => row.object_ref === "nyc-administrative-code:16-120");
  db.prepare("INSERT INTO legal_code_search_documents VALUES (?, ?, ?, ?)").run(document.object_ref, LEGAL_CODE_FAMILY, 0, JSON.stringify(document));
  db.prepare("INSERT INTO legal_code_search_fts (rowid, document_id, search_text) SELECT rowid, document_id, ? FROM legal_code_search_documents").run(document.search_text);
  const find = db.prepare("SELECT d.document_id FROM legal_code_search_fts f JOIN legal_code_search_documents d ON d.rowid = f.rowid WHERE legal_code_search_fts MATCH ?");
  assert.deepEqual(find.all('"receptacles"').map((row) => row.document_id), [document.object_ref]);
  assert.deepEqual(find.all('"16-120"').map((row) => row.document_id), [document.object_ref]);
  assert.deepEqual(find.all('"zoning"'), []);
  db.close();
});
