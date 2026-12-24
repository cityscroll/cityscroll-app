/**
 * Observation envelopes for the document corpus.
 *
 * A family adapter may join pages and cap notice text. This module records
 * each page, sheet or document unit first, with native text and OCR text kept
 * apart. Production recording stays off until a verified source-census receipt
 * and a verified reader-compatibility receipt are both present. A full spool
 * refuses the new reading and leaves the notice itself alone. Hidden workbook
 * cells are not copied. OCR that names no page is coverage loss, not a new page.
 */
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

export const DOCUMENT_CORPUS_OBSERVATION_SCHEMA = "cityscroll.document_corpus_observation.v1";
export const DOCUMENT_CORPUS_SPOOL_SCHEMA = "cityscroll.document_corpus_handoff_spool.v1";
export const CENSUS_RECEIPT_SCHEMA = "cityscroll.document_corpus_source_census.v1";
export const READER_COMPATIBILITY_SCHEMA = "cityscroll.document_reader_compatibility.v1";
export const DEFAULT_SPOOL_LIMIT = 64;

const HEX_DIGEST = /^[a-f0-9]{64}$/;
const NATIVE_METHODS = new Set(["text_layer", "docx_xml", "xlsx_cells"]);

export function sha256Hex(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).toSorted();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function isDigest(value) {
  return typeof value === "string" && HEX_DIGEST.test(value);
}

/** Census and reader receipts must both say they were verified, with digests. */
export function receiptsVerified(receipts) {
  const census = receipts?.census;
  const reader = receipts?.reader;
  if (!census || census.schema !== CENSUS_RECEIPT_SCHEMA || census.status !== "verified") return false;
  if (!isDigest(census.input_digest) || typeof census.revision !== "string" || !census.revision) return false;
  if (!reader || reader.schema !== READER_COMPATIBILITY_SCHEMA || reader.status !== "verified") return false;
  if (!isDigest(reader.conformance_digest)) return false;
  if (!reader.reader || typeof reader.reader.name !== "string" || typeof reader.reader.version !== "string") return false;
  return true;
}

export function createCorpusSpool({ limit = DEFAULT_SPOOL_LIMIT } = {}) {
  return {
    schema: DOCUMENT_CORPUS_SPOOL_SCHEMA,
    limit,
    readings: new Map(),
    refused: 0,
    coverage_loss: [],
  };
}

function readingKey(digest, reader, mode) {
  return canonicalJson([digest, reader?.name || "", reader?.version || "", mode || ""]);
}

function appearanceKey(appearance) {
  return canonicalJson([appearance.family || "", appearance.source_record || "", appearance.url || ""]);
}

function pageNumber(page) {
  return Number.isInteger(page?.page_number) && page.page_number >= 1 ? page.page_number : null;
}

function cellText(cell) {
  if (cell == null || typeof cell === "string" || typeof cell === "number") return cell == null ? "" : String(cell);
  if (cell.hidden === true) return null;
  if (cell.value == null) return "";
  return String(cell.value);
}

function sheetNativeText(sheet) {
  if (!sheet || sheet.hidden === true) return { text: "", hidden: true };
  const rows = Array.isArray(sheet.rows) ? sheet.rows : Array.isArray(sheet.cells) ? [sheet.cells] : [];
  const parts = [];
  let hidden = false;
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : [row];
    const kept = [];
    for (const cell of cells) {
      const text = cellText(cell);
      if (text === null) {
        hidden = true;
        continue;
      }
      if (text) kept.push(text);
    }
    if (kept.length) parts.push(kept.join("\t"));
  }
  return { text: parts.join("\n"), hidden };
}

/**
 * Page, sheet and document units taken from a reading before any family joins
 * or caps the text. Hidden cells stay out. OCR without a page number is loss.
 */
export function unitsFromReading(reading) {
  const units = [];
  const coverageLoss = [];
  const pages = Array.isArray(reading?.pages) ? reading.pages : [];
  for (const page of pages) {
    const number = pageNumber(page);
    const method = page?.method || "none";
    if (method === "ocr" && number == null) {
      coverageLoss.push({ reason: "floating_ocr" });
      continue;
    }
    if (number == null) {
      coverageLoss.push({ reason: "missing_page_number" });
      continue;
    }
    const native = NATIVE_METHODS.has(method) ? String(page.text || "") : String(page.text_layer_text || page.layout_text || "");
    const ocr = method === "ocr" ? String(page.text || "") : "";
    const flags = [];
    let attemptReason = null;
    if (page.ocr_required === true && !ocr) {
      flags.push("unresolved");
      attemptReason = page.ocr_attempted === true ? "ocr_no_text" : "ocr_not_applied";
      coverageLoss.push({ reason: "unresolved_page", page: number });
    }
    if (reading?.reason === "text_truncated") flags.push("reader_truncated");
    units.push({
      unit: reading?.kind === "docx" ? "document" : "page",
      number,
      native_text: native,
      ocr_text: ocr,
      method,
      flags,
      attempt_reason: attemptReason,
    });
  }
  const sheets = Array.isArray(reading?.sheets) ? reading.sheets : [];
  for (const sheet of sheets) {
    const visible = sheetNativeText(sheet);
    const flags = [];
    if (sheet?.hidden === true || visible.hidden) {
      flags.push("hidden_withheld");
      coverageLoss.push({ reason: "hidden_cells_withheld", sheet: sheet?.name || null });
    }
    units.push({
      unit: "sheet",
      number: units.filter((item) => item.unit === "sheet").length + 1,
      native_text: visible.text,
      ocr_text: "",
      method: "xlsx_cells",
      flags,
      attempt_reason: null,
    });
  }
  return { units, coverageLoss };
}

export function observationFromReading(reading, context = {}) {
  const digest = typeof reading?.sha256 === "string" && isDigest(reading.sha256)
    ? reading.sha256
    : sha256Hex(reading?.bytes ?? "");
  const { units, coverageLoss } = unitsFromReading(reading);
  const reader = {
    name: reading?.reader?.name || context.reader_name || "unknown",
    version: reading?.reader?.version || context.reader_version || "unknown",
  };
  const mode = context.mode || reading?.pdf_text_mode || "unspecified";
  const envelope = {
    schema: DOCUMENT_CORPUS_OBSERVATION_SCHEMA,
    source_record: context.source_record ?? null,
    url: context.url ?? null,
    vintage: context.vintage ?? null,
    access: context.access ?? null,
    bytes_digest: digest,
    family: context.family ?? null,
    cache_hit: context.cache_hit === true,
    reader,
    mode,
    flags: coverageLoss.length ? ["coverage_loss"] : [],
    attempt_reasons: [...new Set(units.map((unit) => unit.attempt_reason).filter(Boolean))],
    units,
    coverage_loss: coverageLoss,
  };
  return {
    key: readingKey(digest, reader, mode),
    envelope,
    appearance: {
      family: context.family ?? null,
      source_record: context.source_record ?? null,
      url: context.url ?? null,
      vintage: context.vintage ?? null,
      access: context.access ?? null,
      cache_hit: context.cache_hit === true,
    },
  };
}

/**
 * Record one reading. The same bytes, reader and mode stay one reading and
 * gain an appearance. A new reading past the spool limit is refused.
 */
export function offerObservation(spool, reading, context = {}) {
  const built = observationFromReading(reading, context);
  const existing = spool.readings.get(built.key);
  if (existing) {
    const seen = new Set(existing.appearances.map(appearanceKey));
    const key = appearanceKey(built.appearance);
    if (!seen.has(key)) existing.appearances.push(built.appearance);
    return { recorded: true, duplicate: true, reason: null, coverage_loss: built.envelope.coverage_loss };
  }
  if (spool.readings.size >= spool.limit) {
    spool.refused += 1;
    const loss = [{ reason: "spool_backpressure" }, ...built.envelope.coverage_loss];
    spool.coverage_loss.push(...loss);
    return { recorded: false, duplicate: false, reason: "spool_backpressure", coverage_loss: loss };
  }
  spool.readings.set(built.key, {
    envelope: { ...built.envelope, source_record: null, url: null },
    appearances: [built.appearance],
  });
  if (built.envelope.coverage_loss.length) spool.coverage_loss.push(...built.envelope.coverage_loss);
  return { recorded: true, duplicate: false, reason: null, coverage_loss: built.envelope.coverage_loss };
}

let binding = { active: false, spool: null, receipts: null, prior: null };

/** Tests and refresh bind a spool. Production stays inactive until receipts verify. */
export function bindCorpusHandoff({ spool = null, receipts = null, prior = null, active = null } = {}) {
  const verified = receiptsVerified(receipts);
  binding = {
    active: active == null ? verified : Boolean(active) && verified,
    spool: spool || createCorpusSpool(),
    receipts: receipts || null,
    prior: prior ?? null,
  };
  return { active: binding.active, retained_prior: !binding.active };
}

export function resetCorpusHandoff() {
  binding = { active: false, spool: null, receipts: null, prior: null };
}

export function corpusHandoffBinding() {
  return binding;
}

/** Family collectors call this. It never throws, and it does nothing while inactive. */
export function notePublisherReading(reading, context = {}) {
  try {
    if (!binding.active || !binding.spool) return { recorded: false, reason: "handoff_inactive", coverage_loss: [] };
    return offerObservation(binding.spool, reading, context);
  } catch {
    return { recorded: false, reason: "handoff_inactive", coverage_loss: [{ reason: "observation_withheld" }] };
  }
}

export function loadCorpusReceipts(root) {
  const censusPath = path.join(root, "warehouse/receipts/proof/document_corpus_source_census.json");
  const readerPath = path.join(root, "warehouse/receipts/proof/document_reader_compatibility.json");
  const read = (file) => {
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  return { census: read(censusPath), reader: read(readerPath) };
}

/**
 * Each installed refresh calls this. Unverified receipts keep the prior spool.
 */
export function reconcileCorpusHandoff({ receipts = null, root = null, prior = null, limit = DEFAULT_SPOOL_LIMIT } = {}) {
  const resolved = receipts || (root ? loadCorpusReceipts(root) : null);
  if (!receiptsVerified(resolved)) {
    const retained = prior ?? binding.prior ?? null;
    bindCorpusHandoff({ spool: retained?.readings ? retained : createCorpusSpool({ limit }), receipts: resolved, prior: retained, active: false });
    binding.prior = retained;
    binding.active = false;
    return {
      active: false,
      retained_prior: true,
      coverage_loss: [{ reason: "receipts_unverified" }],
      public_report: publicHandoffReport({ active: false, coverage_loss: [{ reason: "receipts_unverified" }] }),
    };
  }
  const spool = createCorpusSpool({ limit });
  bindCorpusHandoff({ spool, receipts: resolved, prior, active: true });
  return {
    active: true,
    retained_prior: false,
    coverage_loss: [],
    public_report: publicHandoffReport({ active: true, coverage_loss: [] }),
  };
}

export function summarizeSpool(spool) {
  const readings = [...(spool?.readings?.values?.() || [])];
  let appearances = 0;
  let pageReferences = 0;
  const unresolved = [];
  for (const reading of readings) {
    appearances += reading.appearances.length;
    for (const unit of reading.envelope.units) {
      if (unit.unit === "page") pageReferences += 1;
      if (unit.flags?.includes("unresolved")) unresolved.push(unit.number);
    }
  }
  return {
    readings: readings.length,
    appearances,
    page_references: pageReferences,
    unresolved_pages: unresolved.toSorted((left, right) => left - right),
    refused: spool?.refused || 0,
    coverage_loss: spool?.coverage_loss || [],
  };
}

/** Counts and reason codes only. No source address, path or operator detail. */
export function publicHandoffReport(summary) {
  const reasons = [...new Set((summary?.coverage_loss || []).map((item) => item.reason).filter(Boolean))].toSorted();
  return {
    active: summary?.active === true,
    readings: summary?.readings ?? null,
    appearances: summary?.appearances ?? null,
    page_references: summary?.page_references ?? null,
    unresolved_pages: summary?.unresolved_pages || [],
    reasons,
  };
}

function syntheticBookReading(book) {
  const pageCount = book.page_count;
  const unresolved = new Set(book.ocr_required_pages || []);
  const pages = [];
  for (let number = 1; number <= pageCount; number += 1) {
    if (unresolved.has(number)) {
      pages.push({
        page_number: number,
        text: "",
        method: "none",
        ocr_required: true,
        ocr_attempted: false,
        layout_text: "",
      });
    } else {
      pages.push({
        page_number: number,
        text: `page ${number}`,
        method: "text_layer",
        ocr_required: false,
        ocr_attempted: false,
        layout_text: `page ${number}`,
      });
    }
  }
  return {
    kind: "pdf",
    status: "ok",
    reason: null,
    sha256: book.sha256,
    bytes: book.bytes,
    page_count: pageCount,
    pages,
    reader: book.reader || { name: "retained-sample", version: "1" },
    pdf_text_mode: book.mode || "layout",
    cache: { ocr_pages_reused: 0, ocr_pages_run: 0, files_discarded: 0 },
  };
}

/**
 * Replay one retained book through one or more source links.
 * A second call for the same digest does not call `download`.
 */
export function collectRetainedReading({ spool, book, links, download, mode = "layout" }) {
  const digest = book.sha256;
  const key = readingKey(digest, book.reader || { name: "retained-sample", version: "1" }, mode);
  let downloads = 0;
  if (!spool.readings.has(key)) {
    if (typeof download === "function") {
      download(book);
      downloads += 1;
    }
    const reading = syntheticBookReading({ ...book, mode });
    const first = links[0] || {};
    offerObservation(spool, reading, { ...first, mode, cache_hit: false });
    for (const link of links.slice(1)) {
      offerObservation(spool, reading, { ...link, mode, cache_hit: true });
    }
  } else {
    for (const link of links) {
      offerObservation(spool, syntheticBookReading({ ...book, mode }), { ...link, mode, cache_hit: true });
    }
  }
  return { downloads, summary: summarizeSpool(spool) };
}
