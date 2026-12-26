import assert from "node:assert/strict";
import test from "node:test";

import { createCorpusFixture } from "../../test/support/document_corpus_fixture.mjs";
import { handleDocumentCorpusRequest } from "../src/lib/document_corpus.mjs";

test("bulk document corpus exports fail closed with 404 unless explicitly enabled", async () => {
  const fixture = createCorpusFixture();
  fixture.publish("fixture-gate-1");

  const paths = [
    "data/documents/downloads/complete.parquet",
    "data/documents/downloads/complete.jsonl.gz",
    "data/documents/downloads/family/notices.parquet",
    "data/documents/downloads/month/2026-10.jsonl.gz",
  ];

  // Unset or "false" MUST return 404 bulk_downloads_disabled even with a valid R2 corpus head.
  for (const flagValue of [undefined, "false", "0", ""]) {
    const env = { ...fixture.env };
    if (flagValue === undefined) delete env.DOCUMENT_CORPUS_BULK_DOWNLOADS_ENABLED;
    else env.DOCUMENT_CORPUS_BULK_DOWNLOADS_ENABLED = flagValue;
    for (const servedPath of paths) {
      const req = new Request(`https://api.cityscroll.org/${servedPath}`);
      const res = await handleDocumentCorpusRequest(req, env, servedPath, { reader: fixture.reader });
      assert.equal(res?.status, 404, `expected 404 for ${servedPath} with flag=${String(flagValue)}`);
      const body = await res.json();
      assert.equal(body.error, "bulk_downloads_disabled");
    }
  }

  // Bounded status/coverage/page reads remain available while bulk downloads stay disabled.
  const statusEnv = { ...fixture.env, DOCUMENT_CORPUS_BULK_DOWNLOADS_ENABLED: "false" };
  const statusRes = await handleDocumentCorpusRequest(
    new Request("https://api.cityscroll.org/data/documents/status.json"),
    statusEnv,
    "data/documents/status.json",
    { reader: fixture.reader },
  );
  assert.equal(statusRes?.status, 200);

  // Explicit "true" restores export serving for authorized test/opt-in environments.
  const openEnv = { ...fixture.env, DOCUMENT_CORPUS_BULK_DOWNLOADS_ENABLED: "true" };
  const okRes = await handleDocumentCorpusRequest(
    new Request("https://api.cityscroll.org/data/documents/downloads/complete.parquet"),
    openEnv,
    "data/documents/downloads/complete.parquet",
    { reader: fixture.reader },
  );
  assert.equal(okRes?.status, 200);
});
