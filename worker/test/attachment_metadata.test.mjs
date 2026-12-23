import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bundledAttachments,
  handleAttachmentMetadata,
  handleAdminAttachmentMetadata,
  loadAttachmentMetadata,
  mergeAttachments,
  normalizeAttachment,
  refreshNoticeAttachmentHaystack,
} from "../src/attachment_metadata.mjs";
import { annotateSearchMatchProvenance, toRecord } from "../src/lib/notices.mjs";
import { TEXT_PROVENANCE } from "../src/lib/attachment_text.mjs";

const CANNONSVILLE_URL = "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=3&requestId=20240515016&requestStatus=Archived&documentId=37470";

test("bundled Cannonsville metadata remains a visible acceptance exemplar", () => {
  const items = bundledAttachments("20240515016");
  assert.equal(items.length, 1);
  assert.match(items[0].title, /Description, maps, and volume report/);
  assert.equal(items[0].text_status, "ok");
  assert.match(items[0].extracted_text, /187 MBF/);
  // T2 structured tables (species + stand) on the same golden attachment.
  assert.equal(items[0].tables_status, "ok");
  assert.equal(items[0].tables_count, 2);
  assert.equal(items[0].extracted_tables[0].headers[0], "Species");
  assert.equal(items[0].extracted_tables[0].rows[0][0], "Red Oak");
  const record = toRecord({
    request_id: "20240515016",
    document_urls: JSON.stringify([CANNONSVILLE_URL]),
    n_documents: 1,
  });
  assert.equal(record.n_documents, 1);
  assert.deepEqual(record.documents, [CANNONSVILLE_URL]);
  assert.match(record.attachments[0].title, /Cannonsville watershed basin/);
  assert.match(record.attachment_text, /187 MBF/);
  assert.match(record.attachment_tables_text || "", /Red Oak|Shelterwood/);
});

test("search results label attachment-text provenance when the hit is only in the extract", () => {
  const record = {
    title: "Property disposition notice",
    snippet: "Sale of standing timber",
    attachment_text: "187 MBF of hardwood sawtimber in the Cannonsville watershed",
  };
  const annotated = annotateSearchMatchProvenance(record, ["187 mbf"]);
  assert.equal(annotated.match_provenance, TEXT_PROVENANCE);
  assert.equal(annotated.match_evidence.field, "attachment-text");
});

test("haystack refresh merges attachment text into the notices search index", async () => {
  let updated = null;
  const DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (/SELECT haystack/.test(sql)) {
                return { haystack: "cannonsville timber sale" };
              }
              return null;
            },
            async run() {
              if (/UPDATE notices SET haystack/.test(sql)) {
                updated = args[0];
              }
              return { success: true };
            },
          };
        },
      };
    },
  };
  await refreshNoticeAttachmentHaystack(DB, "20240515016", [{
    extracted_text: "187 MBF hardwood sawtimber",
    extracted_tables: [{
      headers: ["Species", "MBF"],
      rows: [["Red Oak", "91.6"]],
      method: "docx_tbl",
    }],
  }]);
  assert.match(updated, /cannonsville timber sale/);
  assert.match(updated, /\[attachment-text\]/);
  assert.match(updated, /187 mbf/);
  assert.match(updated, /\[attachment-tables\]/);
  assert.match(updated, /red oak/);
});

test("portal metadata wins over a title-free dataset URL", () => {
  const merged = mergeAttachments("20250102001", [CANNONSVILLE_URL], [{
    request_id: "20250102001",
    document_id: "37470",
    title: "Map and volume report",
    url: CANNONSVILLE_URL,
    source: "portal",
  }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, "Map and volume report");
  assert.equal(merged[0].source, "portal");
});

test("metadata normalization rejects non-City Record file URLs", () => {
  assert.equal(normalizeAttachment({ request_id: "1", url: "https://example.com/file.pdf" }), null);
  assert.equal(normalizeAttachment({ request_id: "1", url: "https://a856-cityrecord.nyc.gov/RequestDetail/1" }), null);
});

test("public metadata endpoint serves precomputed rows without a portal fetch", async () => {
  const response = await handleAttachmentMetadata(
    new Request("https://api.cityscroll.org/attachment-metadata?id=20240515016"),
    { DB: null },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.n_attachments, 1);
  assert.equal(body.attachments[0].document_id, "37470");
  assert.equal(body.n_with_tables, 1);
  assert.equal(body.attachments[0].tables_count, 2);
  assert.match(response.headers.get("cache-control"), /stale-while-revalidate/);
  // T3: precomputed related edges ride along (no request-time embedding).
  assert.ok(body.related_by_attachment);
  assert.equal(body.related_by_attachment.request_id, "20240515016");
  assert.ok(body.related_by_attachment.related.length >= 1);
  assert.match(body.related_by_attachment.related[0].title || "", /Ashokan|timber|forest|reservoir/i);
});

test("scheduled production detector can require the latest batch receipt", async () => {
  const receipt = { run_id: "att-01-fixture", finished_at: "2026-08-03T12:00:00Z" };
  const DB = { prepare: () => ({ first: async () => receipt }) };
  const response = await handleAttachmentMetadata(
    new Request("https://api.cityscroll.org/attachment-metadata/receipt"),
    { DB },
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).receipt, receipt);
});

test("receipt gate fails closed before the batch has materialized", async () => {
  const DB = { prepare: () => ({ first: async () => null }) };
  const response = await handleAttachmentMetadata(
    new Request("https://api.cityscroll.org/attachment-metadata/receipt"),
    { DB },
  );
  assert.equal(response.status, 503);
});

test("a scanned attachment keeps its pages through metadata merges without becoming searchable text", () => {
  const scan = {
    url: CANNONSVILLE_URL,
    document_id: "37470",
    source: "portal",
    text_status: "read_from_scan",
    text_method: "ocr",
    text_source: "ocr",
    ocr_text: "The amount is $370.",
    ocr_pages: [2],
  };
  const normalized = normalizeAttachment({ ...scan, ocr_pages: JSON.stringify(scan.ocr_pages) }, "20260706041");
  assert.equal(normalized.text_status, "read_from_scan");
  assert.equal(normalized.ocr_text, scan.ocr_text);
  assert.deepEqual(normalized.ocr_pages, [2]);
  const [merged] = mergeAttachments("20260706041", [CANNONSVILLE_URL], [scan]);
  assert.equal(merged.ocr_text, scan.ocr_text);
  assert.equal(merged.extracted_text ?? null, null);
  const record = toRecord({ request_id: "20260706041", document_urls: JSON.stringify([CANNONSVILLE_URL]) }, [merged]);
  assert.equal(record.attachments[0].ocr_text, scan.ocr_text);
  assert.doesNotMatch(record.attachment_text || "", /370/);
});

test("attachment publication persists scan text through metadata-only retries", { skip: !process.versions.sqlite }, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("CREATE TABLE notices (request_id TEXT PRIMARY KEY, haystack TEXT)");
    const DB = {
      prepare(sql) {
        const statement = sqlite.prepare(sql);
        const bind = (...args) => ({
          run: async () => statement.run(...args),
          first: async () => statement.get(...args),
          all: async () => ({ results: statement.all(...args) }),
        });
        return { ...bind(), bind };
      },
      async batch(statements) {
        for (const statement of statements) await statement.run();
      },
    };
    const requestId = "20260706041";
    const official = { url: CANNONSVILLE_URL, document_id: "37470", source: "portal" };
    const scan = { ...official, text_status: "read_from_scan", text_method: "ocr", ocr_text: "Hearing starts at noon.", ocr_pages: [2, 3] };
    for (const attachment of [scan, official]) {
      const payload = { receipt: { run_id: "fixture-publication" }, notices: [{ request_id: requestId, attachments: [attachment] }] };
      const request = new Request("https://example.org/admin/attachment-metadata", {
        method: "POST",
        headers: { Authorization: "Bearer fixture" },
        body: JSON.stringify(payload),
      });
      assert.equal((await handleAdminAttachmentMetadata(request, { DB, ADMIN_KEY: "fixture" })).status, 200);
    }
    const [row] = (await loadAttachmentMetadata(DB, [requestId])).get(requestId);
    assert.equal(row.text_status, "read_from_scan");
    assert.equal(row.ocr_text, scan.ocr_text);
    assert.deepEqual(row.ocr_pages, scan.ocr_pages);
    assert.equal(row.extracted_text ?? null, null);
  } finally {
    sqlite.close();
  }
});
