import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  publishProcurementDocuments,
  readProcurementDocumentPublication,
} from "../tools/publish_procurement_documents.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DATA = path.join(ROOT, "test/fixtures/procurement_documents_publication");
const MANIFEST_PATH = path.join(PUBLIC_DATA, "procurement_documents.json");
const SHARD_PATH = path.join(PUBLIC_DATA, "procurement_documents/rfx-37728.json");
const SECTION_DIR_PATH = path.join(PUBLIC_DATA, "procurement_documents/rfx-37728");

function copyCommittedPublication(destination) {
  mkdirSync(destination, { recursive: true });
  cpSync(MANIFEST_PATH, path.join(destination, "procurement_documents.json"));
  cpSync(path.join(PUBLIC_DATA, "procurement_documents"), path.join(destination, "procurement_documents"), { recursive: true });
}

test("A1: the served manifest and shard declare matching contract bytes and rows", () => {
  const publication = readProcurementDocumentPublication(PUBLIC_DATA);
  assert.equal(publication.manifest.schema, "cityscroll.procurement_document_read_model.v1");
  assert.equal(publication.manifest.representation, "sharded");
  assert.ok(publication.shards.length >= 2, "must retain at least the two pinned reference shards");
  for (const { entry, bytes, shard } of publication.shards) {
    assert.equal(entry.bytes, bytes.length, entry.rfp_id);
    assert.equal(entry.sha256, createHash("sha256").update(bytes).digest("hex"), entry.rfp_id);
    assert.equal(entry.row_count, shard.rows.length, entry.rfp_id);
  }
  const [{ entry, shard }] = publication.shards;
  assert.equal(entry.rfp_id, "37728");
  assert.equal(shard.subject.rfp_id, "37728");
  assert.equal(shard.subject.bpm_id, "37402");
  assert.equal(shard.subject.round_label, "1");

  const events = shard.rows.flatMap((row) => row.events || []);
  assert.deepEqual(events.map((event) => event.local), [
    "2026-11-09T14:00:00",
    "2026-11-09T15:00:00",
  ]);
  const facts = new Map(shard.rows.flatMap((row) => row.facts || []).map((fact) => [fact.id, fact]));
  for (const id of ["bid-bond", "bid-security", "performance-bond", "payment-bond"]) {
    assert.equal(facts.get(id)?.applicability, "not_applicable", id);
  }
});

test("A2: publication copies validated bytes and leaves the shared read model untouched", () => {
  const root = mkdtempSync(path.join(tmpdir(), "procurement-document-publication-"));
  const generatedDir = path.join(root, "generated");
  const siteDataDir = path.join(root, "site/data");
  copyCommittedPublication(generatedDir);
  mkdirSync(siteDataDir, { recursive: true });
  const sharedPath = path.join(siteDataDir, "shared_procurement_read_model.json");
  const sharedBytes = Buffer.from('{"sentinel":"unchanged"}\n');
  writeFileSync(sharedPath, sharedBytes);

  try {
    const baseline = readProcurementDocumentPublication(generatedDir);
    const expectedRowCount = baseline.shards.reduce((sum, item) => sum + item.shard.rows.length, 0);
    const result = publishProcurementDocuments({ generatedDir, siteDataDir });
    assert.equal(result.row_count, expectedRowCount);
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents.json")).equals(readFileSync(MANIFEST_PATH)));
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(readFileSync(SHARD_PATH)));
    assert.ok(readFileSync(sharedPath).equals(sharedBytes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A2: a missing generated shard fails before changing served output", () => {
  const root = mkdtempSync(path.join(tmpdir(), "procurement-document-publication-missing-"));
  const generatedDir = path.join(root, "generated");
  const siteDataDir = path.join(root, "site/data");
  copyCommittedPublication(generatedDir);
  mkdirSync(siteDataDir, { recursive: true });
  const destinationManifest = path.join(siteDataDir, "procurement_documents.json");
  const original = Buffer.from('{"served":"previous"}\n');
  writeFileSync(destinationManifest, original);
  rmSync(path.join(generatedDir, "procurement_documents"), { recursive: true, force: true });

  try {
    assert.throws(
      () => publishProcurementDocuments({ generatedDir, siteDataDir }),
      /missing generated output/,
    );
    assert.ok(readFileSync(destinationManifest).equals(original));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A3: the public readback exposes its generation time and shard hash inputs", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const shardBytes = readFileSync(SHARD_PATH);
  const shard = JSON.parse(shardBytes.toString("utf8"));
  assert.match(manifest.generated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(manifest.shards[0].path, "procurement_documents/rfx-37728.json");
  assert.equal(manifest.shards[0].sha256, createHash("sha256").update(shardBytes).digest("hex"));
  assert.ok(shard.rows.every((row) => /^[a-f0-9]{64}$/.test(row.sha256)));
});

test("A4: companion section-text index and all 13 section shards validate and cover all 237 pages", () => {
  const publication = readProcurementDocumentPublication(PUBLIC_DATA);
  const [{ sectionText }] = publication.shards;
  assert.ok(sectionText, "rfx-37728 must publish companion section-text shards");
  assert.equal(sectionText.index.schema, "cityscroll.procurement_document_section_text_index.v1");
  assert.equal(sectionText.sections.length, 13);
  const totalPages = sectionText.sections.reduce((sum, item) => sum + item.payload.pages.length, 0);
  assert.equal(totalPages, 237);

  const mwbe = sectionText.sections.find((item) => item.entry.id === "mwbe-notice");
  assert.ok(mwbe);
  assert.deepEqual(mwbe.payload.section.pdf_pages, [15, 24]);
  assert.equal(mwbe.payload.pages.length, 10);
  assert.match(mwbe.payload.pages[0].text, /PARTICIPATION BY MINORITY-OWNED/i);

  const wage = sectionText.sections.find((item) => item.entry.id === "prevailing-wage-schedule");
  assert.ok(wage);
  const highlighted = wage.payload.jumps.filter((j) => j.highlight);
  assert.ok(highlighted.some((j) => /electrician/i.test(j.label) && j.pdf_page === 164));
  assert.ok(highlighted.some((j) => /plumber/i.test(j.label) && j.pdf_page === 216));
});

test("A5: publishProcurementDocuments copies all 13 section shards and rejects a tampered section shard", () => {
  const root = mkdtempSync(path.join(tmpdir(), "procurement-section-text-pub-"));
  const generatedDir = path.join(root, "generated");
  const siteDataDir = path.join(root, "site/data");
  copyCommittedPublication(generatedDir);

  try {
    const result = publishProcurementDocuments({ generatedDir, siteDataDir });
    assert.equal(result.shards[0].section_text_count, 13);
    assert.ok(
      readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728/sections/mwbe-notice.json"))
        .equals(readFileSync(path.join(SECTION_DIR_PATH, "sections/mwbe-notice.json"))),
    );

    // Tamper with one section shard and ensure validation fails before touching destination
    const badPath = path.join(generatedDir, "procurement_documents/rfx-37728/sections/cover.json");
    writeFileSync(badPath, `${readFileSync(badPath, "utf8")} `);
    assert.throws(
      () => publishProcurementDocuments({ generatedDir, siteDataDir }),
      /bytes=.*does not match/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6: every published section-text page is free of PUA mojibake, replacement chars, and dot-leader/bullet noise", () => {
  const publication = readProcurementDocumentPublication(PUBLIC_DATA);
  const [{ sectionText }] = publication.shards;
  for (const item of sectionText.sections) {
    for (const pg of item.payload.pages) {
      assert.doesNotMatch(pg.text, /[\uE000-\uF8FF\uFFFD]/, `${item.entry.id} p.${pg.pdf_page} has PUA/replacement char`);
      assert.doesNotMatch(pg.text, /â€|Ã[\x80-\xbf]|Â[\xa0-\xbf]/, `${item.entry.id} p.${pg.pdf_page} has UTF-8/Latin-1 mojibake`);
      assert.doesNotMatch(pg.text, /\.{6,}/, `${item.entry.id} p.${pg.pdf_page} has raw dot-leader run`);
      assert.doesNotMatch(pg.text, /^•\n\n/m, `${item.entry.id} p.${pg.pdf_page} has orphan bullet`);
    }
  }
  const doi = sectionText.sections.find((item) => item.entry.id === "notices-whistleblower-doi");
  assert.ok(doi);
  assert.match(doi.payload.pages.at(-1).text, /• Any employee of a contractor/);
});

test("A7: parser hardening flags scanned attachments, preserves statute/compound hyphens, strips running headers, and builds clean jumps", () => {
  const publication = readProcurementDocumentPublication(PUBLIC_DATA);
  const [{ sectionText }] = publication.shards;
  const byId = new Map(sectionText.sections.map((item) => [item.entry.id, item.payload]));

  // #1: Scanned image pages 65-66 (Attachment A & B) are explicitly flagged ocr_required
  const gs = byId.get("general-specifications");
  const ocrPages = gs.pages.filter((pg) => pg.ocr_required).map((pg) => pg.pdf_page);
  assert.deepEqual(ocrPages, [65, 66]);

  // #2: Real hyphens in legal statutes and compound words are preserved (never swallowed)
  const allText = sectionText.sections.flatMap((s) => s.payload.pages.map((pg) => pg.text)).join("\n");
  assert.match(allText, /Section 6-129/);
  assert.doesNotMatch(allText, /Section 6129|minorityowned|NONRESPONSIVE|30day|antiretaliation/);

  // #3: Clean jump chips (no bogus .pdf root bookmark on cover; real titles on agreement/gen specs/mwbe)
  assert.equal(byId.get("cover").jumps.length, 0);
  assert.ok(byId.get("agreement").jumps.some((j) => j.label === "ARTICLE 1 — THE CONTRACT"));
  assert.ok(byId.get("general-specifications").jumps.some((j) => /Article 2 — CONTRACTOR/i.test(j.label)));
  assert.ok(byId.get("mwbe-notice").jumps.every((j) => !/^Section 6 — 129/.test(j.label)));

  // #4: Tabular sections preserve column layout
  assert.equal(byId.get("schedule-a-reference").layout_mode, "tabular");
  assert.equal(byId.get("schedule-a-insurance").layout_mode, "tabular");

  // #6: Repeated running headers are hoisted and stripped from body pages
  assert.ok(byId.get("mwbe-notice").running_headers.includes("PIN # 84627B0012"));
  assert.ok(byId.get("prevailing-wage-schedule").running_headers.includes("OFFICE OF THE COMPTROLLER, CITY OF NEW YORK"));
  assert.doesNotMatch(byId.get("mwbe-notice").pages[0].text, /^PIN # 84627B0012/m);
});

test("A8: published rfx-37728 shard flags image-only attachments, includes full Schedule A facts, and has kerning-clean excerpts", () => {
  const publication = readProcurementDocumentPublication(PUBLIC_DATA);
  const [{ shard }] = publication.shards;
  const opening = shard.rows.find((row) => row.document_id === "253289498");
  const contract = shard.rows.find((row) => row.document_id === "253286611");
  assert.ok(opening && contract);

  assert.deepEqual(contract.ocr_required_pages, [65, 66]);
  const facts = new Map(contract.facts.map((fact) => [fact.id, fact]));
  assert.equal(facts.get("period-of-performance")?.value, "5 Years from the Order to Work Date");
  assert.equal(facts.get("damage-claims")?.applicability, "required");
  assert.equal(facts.get("subcontracting")?.applicability, "conditional");
  assert.equal(facts.get("liquidated-damages")?.applicability, "conditional");
  assert.equal(facts.get("insurance-other-template-p10")?.applicability, "not_applicable");
  assert.equal(facts.get("insurance-unlabelled-p10"), undefined);

  for (const row of [opening, contract]) {
    for (const item of [...(row.events || []), ...(row.facts || []), ...(row.abstentions || [])]) {
      if (!item.excerpt) continue;
      assert.doesNotMatch(item.excerpt, /Novem ber|Comm ercial|Work ers|Disabi lity|Compensat ion|Bid Sec urity|Prop erty/);
    }
  }
});

test("Meridian Road resolves from its City Record notice to the reviewed PDF excerpts", () => {
  const { manifest, shards } = readProcurementDocumentPublication(PUBLIC_DATA);
  const subject = manifest.subjects["notice:20261019013"];
  assert.equal(subject.rfp_id, "38439");
  const { shard } = shards.find(({ entry }) => entry.rfp_id === subject.rfp_id);
  assert.equal(shard.subject.epin, "84127P0002");
  assert.equal(shard.subject.displayed_id, "038087");
  assert.deepEqual(shard.rows.map((row) => row.document_id), ["126232242", "255189851", "257675655", "258285320"]);
  assert.deepEqual(shard.rows.map((row) => row.page_count), [8, 92, 91, 8]);
  assert.deepEqual(shard.rows[1].ocr_required_pages, [17, 18]);
  assert.ok(shard.rows[2].ocr_required_pages.length > 0);

  const fixtures = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/navigator_rfx_document_facts/meridian-pages.json"), "utf8"));
  for (const [index, fixture] of fixtures.entries()) {
    const row = shard.rows[index];
    assert.equal(row.sha256, fixture.sha256);
    assert.equal(row.facts.length, fixture.locators.length);
    for (const [id, page, anchor] of fixture.locators) {
      const fact = row.facts.find((item) => item.id === id);
      assert.equal(fact.pdf_page, page, id);
      assert.ok(fact.excerpt.includes(anchor), id);
      assert.equal(fact.excerpt_sha256, createHash("sha256").update(fact.excerpt).digest("hex"), id);
      assert.ok(row.sections.some(({ pdf_pages: [first, last] }) => first <= page && page <= last), id);
      assert.ok(!row.ocr_required_pages.includes(page), id);
      assert.doesNotMatch(fact.excerpt, /Comm ercial|Work ers|Disabi lity|Compensat ion/i, id);
    }
  }
});

test("a work index entry for a document that is not in its parent shard is rejected before publication", () => {
  const root = mkdtempSync(path.join(tmpdir(), "procurement-work-index-tamper-"));
  const generatedDir = path.join(root, "generated");
  const siteDataDir = path.join(root, "site");
  copyCommittedPublication(generatedDir);
  copyCommittedPublication(siteDataDir);
  const servedManifest = readFileSync(path.join(siteDataDir, "procurement_documents.json"));
  const servedShard = readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json"));
  const text = "The contractor shall replace the roof membrane at Public School 19, including flashing and drains.";
  const badIndex = {
    schema: "cityscroll.procurement_document_work_index.v1",
    version: 1,
    generated_at: "2026-12-12T15:00:00.000Z",
    coverage: { eligible: 1, indexed: 1, abstained: 0, fetch_failed: 0 },
    entries: [{
      rfp_id: "37728",
      document_id: "999999999",
      document_label: "Request for Proposals.pdf",
      document_sha256: "ab".repeat(32),
      round_label: "1",
      standing: "solicitation",
      section_id: "scope-specifications",
      section_label: "Specifications and scope of work",
      pdf_pages: [1, 1],
      page: 1,
      anchor: "SECTION II: SCOPE OF WORK",
      text,
      text_sha256: createHash("sha256").update(text).digest("hex"),
      revision: {
        round_label: "1",
        document_id: "999999999",
        document_sha256: "ab".repeat(32),
        section_id: "scope-specifications",
        pdf_pages: [1, 1],
      },
    }],
    abstentions: [],
  };
  const bytes = Buffer.from(`${JSON.stringify(badIndex, null, 2)}\n`);
  const manifest = JSON.parse(readFileSync(path.join(generatedDir, "procurement_documents.json"), "utf8"));
  manifest.coverage.work = badIndex.coverage;
  manifest.work_index = {
    schema: badIndex.schema,
    version: 1,
    path: "procurement_documents/work.json",
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  writeFileSync(path.join(generatedDir, "procurement_documents.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(generatedDir, "procurement_documents/work.json"), bytes);
  try {
    assert.throws(
      () => publishProcurementDocuments({ generatedDir, siteDataDir }),
      /not in parent/,
    );
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents.json")).equals(servedManifest));
    assert.ok(readFileSync(path.join(siteDataDir, "procurement_documents/rfx-37728.json")).equals(servedShard));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
