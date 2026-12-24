import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  activeManifestKey,
  pageObjectKey,
  priorManifestKey,
  readCommentWindowPage,
} from "../worker/src/lib/comment_window_delivery.mjs";

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function manifest(vintage, rows, { breakHash = false, dropPage = false } = {}) {
  const body = `${JSON.stringify(rows)}\n`;
  const sha = digest(body);
  const pages = dropPage ? [] : [{
    index: 0,
    name: "page-0000.json",
    sha256: breakHash ? digest(`${body}tamper`) : sha,
    bytes: Buffer.byteLength(body),
    count: rows.length,
  }];
  return {
    manifest: {
      schema: "cityscroll.comment_window_manifest.v1",
      vintage,
      content_sha256: "c".repeat(64),
      page_count: dropPage ? 1 : pages.length,
      pages,
    },
    body,
    sha,
  };
}

function bucket(objects) {
  return {
    async get(key) {
      if (!objects.has(key)) return null;
      return { async text() { return objects.get(key); } };
    },
  };
}

const rows = [{ request_id: "20261204021", disposition: "measured" }];
const priorRows = [{ request_id: "20260916002", disposition: "measured" }];

test("the delivery module does not call the network or substitute a seed", async () => {
  const source = readFileSync(new URL("../worker/src/lib/comment_window_delivery.mjs", import.meta.url), "utf8");
  assert.equal(source.includes("data.cityofnewyork.us"), false);
  assert.equal(source.includes("fetch("), false);
  const previous = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("user route attempted a live request"); };
  try {
    const unbound = await readCommentWindowPage({});
    assert.equal(unbound.ok, false);
    assert.equal(unbound.rows, null);
    assert.equal(unbound.prior_vintage, null);
    assert.equal(unbound.reason, "data_plane_unbound");
  } finally {
    globalThis.fetch = previous;
  }
});

test("a bad active page returns the prior vintage and a missing prior stays empty", async () => {
  const active = manifest("2026-12-24", rows, { breakHash: true });
  const prior = manifest("2026-12-03", priorRows);
  const objects = new Map([
    [activeManifestKey("production"), JSON.stringify(active.manifest)],
    [priorManifestKey("production"), JSON.stringify(prior.manifest)],
    [pageObjectKey(active.manifest.pages[0].sha256), active.body],
    [pageObjectKey(prior.sha), prior.body],
  ]);
  const served = await readCommentWindowPage({ DATA_PLANE: bucket(objects) });
  assert.equal(served.served, "prior");
  assert.equal(served.vintage, "2026-12-03");
  assert.equal(served.prior_vintage, "2026-12-03");
  assert.equal(served.rows[0].request_id, "20260916002");
  assert.equal(served.reason, "bad_page_hash");

  const absent = new Map([
    [activeManifestKey("production"), JSON.stringify(manifest("2026-12-24", rows, { dropPage: true }).manifest)],
  ]);
  const empty = await readCommentWindowPage({ DATA_PLANE: bucket(absent) });
  assert.equal(empty.ok, false);
  assert.equal(empty.rows, null);
  assert.equal(empty.served, "none");
  assert.equal(empty.prior_vintage, null);
});

test("a complete active page is served from the data plane", async () => {
  const active = manifest("2026-12-24", rows);
  const objects = new Map([
    [activeManifestKey("production"), JSON.stringify(active.manifest)],
    [pageObjectKey(active.sha), active.body],
  ]);
  const served = await readCommentWindowPage({ DATA_PLANE: bucket(objects), DATA_PLANE_CHANNEL: "production" }, { page: 0 });
  assert.equal(served.ok, true);
  assert.equal(served.served, "active");
  assert.equal(served.vintage, "2026-12-24");
  assert.equal(served.rows.length, 1);
});
