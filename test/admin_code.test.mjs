import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ADMIN_CODE_MANIFEST,
  ADMIN_CODE_SEARCH_INDEX_PATH,
  adminCodeSearchDocuments,
  lookupAdminCodeCitation,
  normalizeAdminCodeCitation,
  renderAdminCodeProvisionDocument,
  searchAdminCodeDocuments,
} from "../site/admin_code.mjs";
import searchIndex from "./fixtures/legal_code/search.fixture.json" with { type: "json" };
import canaries from "./fixtures/legal_code/canaries.fixture.json" with { type: "json" };
import pagesEdge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { admitSearchDocument } from "../site/search_document_contract.mjs";

function rowFor(entry) {
  return canaries[entry.id];
}

test("Administrative Code citation normalization resolves the three launch canaries", () => {
  const cases = [
    ["§ 16-120", "16-120"],
    ["16-120", "16-120"],
    ["Admin Code 16-120", "16-120"],
    ["NYC Administrative Code § 20-912", "20-912"],
    ["section 28-103.22", "28-103.22"],
    ["28 103.22", "28-103.22"],
  ];
  for (const [input, citation] of cases) {
    assert.equal(normalizeAdminCodeCitation(input), citation, input);
    const resolved = lookupAdminCodeCitation(input);
    assert.deepEqual(resolved?.id, `nyc-administrative-code:${citation}`);
    assert.ok(resolved?.shard);
  }
});

test("the materialization retains corpus identity, hierarchy, source provenance, and current text", () => {
  assert.equal(ADMIN_CODE_MANIFEST.corpus.id, "nyc-administrative-code");
  assert.equal(ADMIN_CODE_MANIFEST.source.system, "american_legal_publishing");
  assert.equal(ADMIN_CODE_MANIFEST.source.asset_kind, "bulk_xml_zip");
  for (const citation of ["§ 16-120", "§ 20-912", "§ 28-103.22"]) {
    const row = rowFor(lookupAdminCodeCitation(citation));
    assert.equal(row.corpus_id, "nyc-administrative-code");
    assert.equal(row.level, "section");
    assert.ok(row.source.url.startsWith("https://codelibrary.amlegal.com/"));
    assert.match(row.source.content_hash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(row.hierarchy.length);
  }
  assert.match(rowFor(lookupAdminCodeCitation("16-120")).current_text, /receptacles/i);
  assert.equal(rowFor(lookupAdminCodeCitation("28-103.22")).status, "repealed");
});

test("legal-code search is bounded, typed, and admits exact citation documents", () => {
  assert.equal(ADMIN_CODE_SEARCH_INDEX_PATH, "data/legal_code/search.json");
  // The committed manifest is the launch-citation canary; the served
  // legal-code release carries the full corpus counts and citations.
  assert.equal(ADMIN_CODE_MANIFEST.counts, undefined);
  assert.ok(lookupAdminCodeCitation("14-154"), "pinned references include mandate citations");
  assert.equal(adminCodeSearchDocuments(searchIndex).length, searchIndex.documents.length);
  const exact = searchAdminCodeDocuments("16 120", { limit: 8, index: searchIndex });
  assert.equal(exact[0].object_ref, "nyc-administrative-code:16-120");
  const admitted = admitSearchDocument(exact[0]);
  assert.equal(admitted.outcome, "indexed");
  assert.equal(admitted.document.object_type, "legal_code");
  assert.equal(admitted.document.domain, "legal");
  assert.ok(searchAdminCodeDocuments("receptacles", { limit: 3, index: searchIndex }).length <= 3);
  assert.equal(searchAdminCodeDocuments("not-a-real-code-term", { index: searchIndex }).length, 0);
});

test("provision detail page is source-labeled and does not claim modeled history", () => {
  const row = rowFor(lookupAdminCodeCitation("20-912"));
  const html = renderAdminCodeProvisionDocument(row);
  assert.match(html, /<a class="skip" href="#main">Skip to content<\/a>/);
  assert.match(html, /<main id="main" tabindex="-1">/);
  assert.match(html, /main:focus\{outline:3px solid/);
  assert.match(html, /Administrative Code § 20-912/);
  assert.match(html, /Current text/);
  assert.match(html, /American Legal Publishing/);
  assert.match(html, /No modeled changes yet/);
});

test("provision detail renders the materialized current version and immutable history", () => {
  const row = rowFor(lookupAdminCodeCitation("20-912"));
  const html = renderAdminCodeProvisionDocument(row, {
    versions: [
      { id: "version-old", provision_id: row.id, valid_from: null, valid_to: "2026-11-01", text: "Old text.", status: "superseded" },
      { id: "version-new", provision_id: row.id, valid_from: "2026-11-01", valid_to: null, text: "New text.", status: "current" },
    ],
  });
  assert.match(html, /New text\./);
  assert.match(html, /Version history/);
  assert.match(html, /data-code-version-id="version-old"/);
  assert.match(html, /2026-11-01[\s\S]*current/);
});

test("Pages edge serves provision detail from a committed shard", async () => {
  const entry = lookupAdminCodeCitation("16-120");
  const shard = rowFor(entry);
  const response = await pagesEdge.fetch(
    new Request("https://cityscroll.org/administrative-code/16-120/"),
    {
      ASSETS: {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/data/agency_obligations_lookup.json") {
            return Response.json({ by_agency: {} });
          }
          if (path === "/data/legal_code/manifest.json") return new Response(null, { status: 404 });
          assert.equal(path, `/data/legal_code/${entry.shard}`);
          return new Response(JSON.stringify({ rows: [shard] }), {
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    },
  );
  assert.equal(edgeRequestKind("https://cityscroll.org/administrative-code/16-120/"), "legal-code");
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Receptacles for the removal of waste material/);
});

test("Pages uses the served release manifest and rejects a shard from another release", async () => {
  const entry = lookupAdminCodeCitation("16-120");
  const shard = rowFor(entry);
  const fetched = [];
  const read = (shardRelease) => pagesEdge.fetch(
    new Request("https://cityscroll.org/administrative-code/16-120/"),
    {
      ASSETS: {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/data/agency_obligations_lookup.json") {
            return Response.json({ by_agency: {} });
          }
          return new Response("Not Found", { status: 404 });
        },
      },
      DATA_PLANE_FETCH: async (url) => {
        const pathname = new URL(url).pathname;
        fetched.push(pathname);
        if (pathname === "/data/legal_code/manifest.json") {
          return Response.json(ADMIN_CODE_MANIFEST, {
            headers: { "x-cityscroll-data-release": "legal-code@test" },
          });
        }
        assert.equal(pathname, `/data/legal_code/${entry.shard}`);
        return Response.json({ rows: [shard] }, {
          headers: { "x-cityscroll-data-release": shardRelease },
        });
      },
    },
  );
  const response = await read("legal-code@test");
  assert.equal(response.status, 200);
  assert.deepEqual(fetched, ["/data/legal_code/manifest.json", `/data/legal_code/${entry.shard}`]);
  assert.match(await response.text(), /Receptacles for the removal of waste material/);
  assert.equal((await read("legal-code@different")).status, 503);
});
