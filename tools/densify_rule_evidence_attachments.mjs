#!/usr/bin/env node
/**
 * Densify rule_evidence stamps from City Record GetFile PDF attachments when
 * SODA body fields are empty (modern Agency Rules common case).
 *
 * Re-stamps body_topic_keys + citation_keys only; never commits PDF prose.
 * Attachments are read through the shared document reader; a rule attachment
 * that exists only as a scan is read by bounded offline OCR and the densify
 * mark names it, so scan-derived evidence is never taken for a text layer.
 *
 *   node tools/densify_rule_evidence_attachments.mjs --ids 20260708002,20260605008
 *   node tools/densify_rule_evidence_attachments.mjs --from-fixture
 *   node tools/densify_rule_evidence_attachments.mjs --limit 12
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  extractRuleEvidenceStamp,
  RULE_EVIDENCE_STAMP_SCHEMA,
} from "../site/rule_evidence_stamps.mjs";
import {
  assertAttachmentOcrReady,
  attachmentReadFailure,
  ocrTextFromReading,
  createAttachmentOcrBudget,
  readAttachmentDocument,
  textLayerTextFromReading,
} from "../warehouse/lib/attachment_document_read.mjs";
import { notePublisherReading, reconcileCorpusHandoff } from "../warehouse/lib/document_corpus_handoff.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RULES = join(ROOT, "site/data/rules_domain_observations.json");
const FIXTURE = join(ROOT, "test/fixtures/rule_attachment_text.json");
const RECEIPT = join(
  ROOT,
  "docs/evidence/mandate-rule-attachment-densify/receipt.json",
);
const DEFAULT_CACHE_DIR = join(ROOT, "warehouse/raw/attachment-reader-cache");
const CITY_RECORD = "https://a856-cityrecord.nyc.gov";
const UA = "CityScrollBot/1.0 (+https://cityscroll.org; rule-evidence densify)";

function parseArgs(argv) {
  const out = {
    fromFixture: false,
    ids: null,
    limit: 16,
    delayMs: 1200,
    dryRun: false,
    force: false,
    cacheDir: DEFAULT_CACHE_DIR,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--from-fixture") out.fromFixture = true;
    else if (argv[i] === "--dry-run") out.dryRun = true;
    else if (argv[i] === "--force") out.force = true;
    else if (argv[i] === "--cache-dir") out.cacheDir = argv[++i];
    else if (argv[i] === "--limit") out.limit = Number(argv[++i]) || 16;
    else if (argv[i] === "--delay-ms") out.delayMs = Number(argv[++i]) || 1200;
    else if (argv[i] === "--ids") {
      out.ids = String(argv[++i] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function needsDensify(stamp) {
  if (!stamp || stamp.schema !== RULE_EVIDENCE_STAMP_SCHEMA) return true;
  const bodyEmpty = !Array.isArray(stamp.body_topic_keys) || stamp.body_topic_keys.length === 0;
  const citeEmpty = !Array.isArray(stamp.citation_keys) || stamp.citation_keys.length === 0;
  return bodyEmpty || citeEmpty;
}

function mergeStamp(previous, next) {
  // Prefer densified body/citation; keep title topic keys when densify adds little.
  const topic = [...new Set([
    ...(Array.isArray(next?.topic_keys) ? next.topic_keys : []),
    ...(Array.isArray(previous?.topic_keys) ? previous.topic_keys : []),
  ])].slice(0, 32);
  return {
    schema: RULE_EVIDENCE_STAMP_SCHEMA,
    topic_keys: topic,
    body_topic_keys: (next?.body_topic_keys?.length ? next.body_topic_keys : previous?.body_topic_keys) || [],
    citation_keys: (next?.citation_keys?.length ? next.citation_keys : previous?.citation_keys) || [],
    lifecycle_status: next?.lifecycle_status || previous?.lifecycle_status || "unknown",
    effective_date: next?.effective_date ?? previous?.effective_date ?? null,
    adoption_date: next?.adoption_date ?? previous?.adoption_date ?? null,
    negative_evidence: (next?.negative_evidence?.length
      ? next.negative_evidence
      : previous?.negative_evidence) || [],
  };
}

async function extractGetFileDocumentId(requestId) {
  const res = await fetch(`${CITY_RECORD}/RequestDetail/${encodeURIComponent(requestId)}`, {
    headers: { "User-Agent": UA, Accept: "text/html" },
  });
  if (!res.ok) throw new Error(`RequestDetail HTTP ${res.status} for ${requestId}`);
  const html = await res.text();
  const match = html.match(/GetFile\?([^"'>\s]+)/i);
  if (!match) return null;
  const params = new URLSearchParams(match[1].replace(/&amp;/g, "&"));
  return {
    documentId: params.get("documentId"),
    sectionId: params.get("sectionId") || "4",
    requestStatus: params.get("requestStatus") || "Archived",
  };
}

function attachmentUrl(requestId, meta) {
  return `${CITY_RECORD}/Search/GetFile?sectionId=${encodeURIComponent(meta.sectionId)}`
    + `&requestId=${encodeURIComponent(requestId)}`
    + `&requestStatus=${encodeURIComponent(meta.requestStatus)}`
    + `&documentId=${encodeURIComponent(meta.documentId)}`;
}

async function fetchAttachmentBytes(url, requestId) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "*/*" },
  });
  if (!res.ok) throw new Error(`GetFile HTTP ${res.status} for ${requestId}`);
  return Buffer.from(await res.arrayBuffer());
}

/** One id's read text: a plain string, or a scan read marked as OCR. */
function attachmentText(value) {
  if (typeof value === "string") return value ? { text: value, textSource: null } : null;
  const text = String(value?.text || "");
  if (!text) return null;
  return {
    text,
    textSource: value.text_source === "ocr" ? "ocr" : null,
    ocrPages: value.ocr_pages || [],
    sourceUrl: value.source_url || null,
    kind: value.kind,
  };
}

export function densifyRulesFromAttachmentText(rulesDoc, textById = {}, { force = false } = {}) {
  const rows = Array.isArray(rulesDoc?.rows) ? rulesDoc.rows : [];
  let densified = 0;
  let datesHeld = 0;
  const nextRows = rows.map((row) => {
    const id = String(row.request_id || "");
    const read = attachmentText(textById[id]);
    if (!read) return row;
    if (!force && !needsDensify(row.rule_evidence)) return row;
    const stamped = extractRuleEvidenceStamp({
      short_title: row.short_title,
      type_of_notice_description: row.type_of_notice_description,
      additional_description_1: read.text.slice(0, 40_000),
    });
    densified += 1;
    const scan = read.textSource === "ocr";
    if (scan) {
      const baseline = row.rule_evidence || {};
      datesHeld += ["effective_date", "adoption_date"].filter((key) => stamped[key] && stamped[key] !== baseline[key]).length;
    }
    return {
      ...row,
      ...(scan ? {} : { rule_evidence: force ? stamped : mergeStamp(row.rule_evidence, stamped) }),
      rule_evidence_densify: {
        method: read.kind === "docx" ? "city_record_getfile_docx" : "city_record_getfile_pdf_v1",
        source: "attachment_text",
        ...(scan ? {
          text_source: "ocr", text_method: "ocr", ocr_pages: read.ocrPages, scan_evidence: stamped,
          ...(read.sourceUrl ? { source_url: read.sourceUrl } : {}),
        } : {}),
      },
    };
  });
  return {
    doc: {
      ...rulesDoc,
      rows: nextRows,
      rule_evidence_attachment_densified_at: new Date().toISOString(),
    },
    densified,
    datesHeld,
  };
}

async function densifyLive(rulesDoc, { ids, limit, delayMs, force = false, cacheDir = DEFAULT_CACHE_DIR }) {
  // A missing OCR tool is a broken run, not an unread document: fail before any fetch.
  await assertAttachmentOcrReady();
  const targets = (rulesDoc.rows || [])
    .filter((row) => (!ids || ids.includes(String(row.request_id)))
      && (force || needsDensify(row.rule_evidence)))
    .slice(0, limit);
  const textById = Object.create(null);
  const failures = [];
  let ocrReads = 0;
  const budget = createAttachmentOcrBudget();
  for (const row of targets) {
    const id = String(row.request_id);
    try {
      const meta = await extractGetFileDocumentId(id);
      if (!meta?.documentId) {
        failures.push({ request_id: id, error: "no_getfile_document" });
        await sleep(delayMs);
        continue;
      }
      const sourceUrl = attachmentUrl(id, meta);
      const bytes = await fetchAttachmentBytes(sourceUrl, id);
      const reading = await readAttachmentDocument(bytes, {
        cacheDir,
        pdfTextMode: "poppler_reading_order",
        ocr: budget.ocrOptions(),
      });
      budget.note(reading);
      notePublisherReading(reading, {
        source_record: id,
        url: sourceUrl,
        vintage: null,
        access: "anonymous-direct-http",
        family: "rule_attachment",
        mode: "poppler_reading_order",
        cache_hit: (reading?.cache?.ocr_pages_reused || 0) > 0,
      });
      const layerText = textLayerTextFromReading(reading);
      const scanText = ocrTextFromReading(reading);
      if (layerText.trim().length > 40) {
        textById[id] = reading.kind === "docx" ? { text: layerText, kind: "docx" } : layerText;
      } else if (scanText.trim().length > 40) {
        textById[id] = { text: scanText, text_source: "ocr", ocr_pages: reading.ocr_applied_pages, source_url: sourceUrl };
        ocrReads += 1;
      } else {
        failures.push({ request_id: id, error: attachmentReadFailure(reading) || "empty_pdf_text" });
      }
    } catch (err) {
      failures.push({ request_id: id, error: String(err?.message || err) });
    }
    await sleep(delayMs);
  }
  return { textById, failures, attempted: targets.map((r) => r.request_id), ocrReads, ocrPagesRun: budget.pagesUsed() };
}

async function main() {
  reconcileCorpusHandoff({ root: ROOT });
  const args = parseArgs(process.argv);
  if (!existsSync(RULES)) throw new Error(`missing ${RULES}`);
  const rulesDoc = JSON.parse(readFileSync(RULES, "utf8"));
  let textById = Object.create(null);
  let failures = [];
  let attempted = [];
  let ocrReads = 0;
  let ocrPagesRun = 0;

  if (args.fromFixture) {
    if (!existsSync(FIXTURE)) throw new Error(`missing ${FIXTURE}`);
    textById = JSON.parse(readFileSync(FIXTURE, "utf8"));
    attempted = Object.keys(textById);
  } else {
    const live = await densifyLive(rulesDoc, args);
    textById = live.textById;
    failures = live.failures;
    attempted = live.attempted;
    ocrReads = live.ocrReads;
    ocrPagesRun = live.ocrPagesRun;
  }

  const { doc, densified, datesHeld } = densifyRulesFromAttachmentText(rulesDoc, textById, {
    force: args.force,
  });
  if (!args.dryRun && densified > 0) {
    writeFileSync(RULES, `${JSON.stringify(doc, null, 2)}\n`);
  }
  mkdirSync(dirname(RECEIPT), { recursive: true });
  const receipt = {
    schema: "cityscroll.mandate_rule_attachment_densify.v1",
    built_at: new Date().toISOString(),
    method: args.fromFixture ? "fixture" : "city_record_getfile_pdf_v1",
    reader: "document_reader",
    attempted_count: attempted.length,
    densified_count: densified,
    densified_ids: Object.keys(textById).sort(),
    ocr_reads: ocrReads,
    scan_dates_held: datesHeld,
    ocr_pages_run: ocrPagesRun,
    failures,
  };
  writeFileSync(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(
    `${args.dryRun ? "dry-run" : "wrote"} rules densify densified=${densified} attempted=${attempted.length} failures=${failures.length}`,
  );
  console.log(`receipt ${RECEIPT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
