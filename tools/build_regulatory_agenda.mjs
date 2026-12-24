#!/usr/bin/env node
/* Host-side Tier 1 acquisition for NYC Rules regulatory agendas. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REGULATORY_AGENDA_INDEX_URL,
  buildRegulatoryAgendaMaterialization,
  extractRegulatoryAgendaItems,
  parseRegulatoryAgendaIndex,
  partitionRegulatoryAgendaItems,
} from "../site/regulatory_agenda.mjs";
import {
  assertAttachmentOcrReady,
  attachmentReadFailure,
  createAttachmentOcrBudget,
  ocrTextFromReading,
  readAttachmentDocument,
  textLayerTextFromReading,
} from "../warehouse/lib/attachment_document_read.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "site/data/regulatory_agenda.json");
const RECEIPT = join(ROOT, "warehouse/receipts/proof/regulatory_agenda_latest.json");
const DEFAULT_CACHE_DIR = join(ROOT, "warehouse/raw/attachment-reader-cache");
const UA = "CityScrollBot/1.0 (+https://cityscroll.org; regulatory-agenda)";

function args(argv) {
  const out = { fixture: null, indexUrl: REGULATORY_AGENDA_INDEX_URL, cacheDir: DEFAULT_CACHE_DIR };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--fixture") out.fixture = argv[++i];
    else if (argv[i] === "--index-url") out.indexUrl = argv[++i];
    else if (argv[i] === "--cache-dir") out.cacheDir = argv[++i];
  }
  return out;
}

async function getText(url) {
  const response = await fetch(url, { headers: { Accept: "text/html,application/pdf,*/*", "User-Agent": UA } });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

async function acquireLive(indexUrl, { cacheDir = DEFAULT_CACHE_DIR } = {}) {
  // A missing OCR tool is a broken run, not an unread document: fail before any fetch.
  await assertAttachmentOcrReady();
  const indexResponse = await getText(indexUrl);
  const index = parseRegulatoryAgendaIndex(await indexResponse.text(), {
    indexUrl,
    retrievedAt: new Date().toISOString(),
  });
  const documents = [];
  const items = [];
  const budget = createAttachmentOcrBudget();
  for (const document of index.documents) {
    try {
      const response = await getText(document.publisher_document);
      const reading = await readAttachmentDocument(Buffer.from(await response.arrayBuffer()), {
        cacheDir,
        pdfTextMode: "poppler_reading_order",
        ocr: budget.ocrOptions(),
      });
      budget.note(reading);
      if (reading.status === "failed" || reading.status === "unsupported" || !reading.pages.some((page) => page.text.trim())) {
        documents.push({ ...document, retrieval_status: "failed", reading_reason: attachmentReadFailure(reading) || "document_read_failed" });
        continue;
      }
      const layerText = textLayerTextFromReading(reading);
      const ocrText = ocrTextFromReading(reading);
      const ocrPages = [...(reading.ocr_applied_pages || [])];
      const acquired = {
        ...document,
        retrieval_status: "available",
        ...(ocrPages.length ? { text_source: reading.pages.some((page) => page.method === "text_layer" && page.text) ? "mixed" : "ocr", ocr_pages: ocrPages } : {}),
      };
      const partitioned = partitionRegulatoryAgendaItems(
        extractRegulatoryAgendaItems(layerText, acquired),
        ocrText ? extractRegulatoryAgendaItems(ocrText, acquired) : [],
        { ocrPages },
      );
      documents.push(acquired);
      items.push(...partitioned.items);
    } catch (error) {
      documents.push({ ...document, retrieval_status: "failed", retrieval_error: String(error?.message || error) });
    }
  }
  return { index, documents, items, ocrPagesRun: budget.pagesUsed() };
}

function acquireFixture(path) {
  const fixture = JSON.parse(readFileSync(path, "utf8"));
  const index = parseRegulatoryAgendaIndex(fixture.index_html, {
    indexUrl: fixture.index_url || REGULATORY_AGENDA_INDEX_URL,
    retrievedAt: fixture.retrieved_at || "2026-08-28T00:00:00Z",
  });
  const documents = index.documents.map((document) => {
    const text = fixture.documents?.[document.publisher_document] || fixture.documents?.[document.agency_code];
    return { document, text };
  });
  return {
    index,
    documents: documents.map(({ document, text }) => ({ ...document, retrieval_status: text ? "available" : "not_yet_acquired" })),
    items: documents.flatMap(({ document, text }) => text ? extractRegulatoryAgendaItems(text, document) : []),
  };
}

const options = args(process.argv);
const acquired = options.fixture ? acquireFixture(options.fixture) : await acquireLive(options.indexUrl, { cacheDir: options.cacheDir });
const materialization = buildRegulatoryAgendaMaterialization({
  ...acquired,
  generatedAt: acquired.index.retrieved_at || new Date().toISOString(),
});
mkdirSync(dirname(OUT), { recursive: true });
mkdirSync(dirname(RECEIPT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(materialization, null, 2)}\n`);
writeFileSync(RECEIPT, `${JSON.stringify({
  schema: "cityscroll.regulatory_agenda_receipt.v1",
  generated_at: materialization.generated_at,
  source: materialization.source,
  reader: "document_reader",
  ocr_pages_run: acquired.ocrPagesRun || 0,
  checks: materialization.checks,
  agenda_link_metrics: materialization.agenda_link_bridge.metrics,
}, null, 2)}\n`);
console.log(`wrote ${OUT} agencies=${materialization.counts.agencies} items=${materialization.counts.items}`);
