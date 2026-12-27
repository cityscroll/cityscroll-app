/**
 * Bounded, verbatim scope-of-work extracts for solicitation documents.
 *
 * The extract is built only from page text already tied to a parent document
 * hash. It does not fetch, does not read a PDF, and does not invent a
 * description from a title or a section name. A section that fails a check is
 * recorded as an abstention; the parent document is left in place.
 */
import { createHash } from "node:crypto";

export const WORK_INDEX_SCHEMA = "cityscroll.procurement_document_work_index.v1";
export const WORK_INDEX_VERSION = 1;
export const WORK_INDEX_RELATIVE_PATH = "procurement_documents/work.json";
export const MAX_WORK_EXTRACT_BYTES = 4096;

export const ABSTENTION_REASONS = Object.freeze([
  "html_response",
  "image_only",
  "wrong_parent",
  "wrong_standing",
  "wrong_round",
  "superseded_addendum",
  "boilerplate",
  "missing_bytes",
  "oversized",
]);

const FETCH_FAILURE_TYPES = new Set([
  "html_response",
  "access_required",
  "http_error",
  "empty_response",
  "non_pdf_signature",
  "redirect_rejected",
  "host_rejected",
  "oversize_declared",
  "oversize_streamed",
  "document_store_failed",
  "extract_failed",
  "bad_hash",
]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;
const CONTACT_TAIL_RE = /\b(?:questions?|contact)\s*:\s*[A-Z][a-z]+(?:\s+[A-Z][a-z.]+){0,3}\s*$/i;
const CONTACT_LINE_RE = /^(?:questions?|contact|e-?mail|phone|tel(?:ephone)?|fax)\s*[:,]?\s*(?:[A-Z][a-z]+(?:\s+[A-Z][a-z.]+){0,3})?\s*$/i;
const SCOPE_HEADING_RE = /^(?:SECTION\s+[A-Z0-9]+[:.\-]+\s*)?SCOPE\s+OF\s+(?:WORK|SERVICES)\b/i;
const SCOPE_LABEL_RE = /\bSCOPE\s+OF\s+(?:WORK|SERVICES)\b|\bDESCRIPTION\s+OF\s+WORK\b/i;
const ROUND_RE = /\bround\s*(?:no\.?|#|:)?\s*(\d+)\b/i;
const ADDENDUM_RE = /\baddend(?:um|a)\s*(?:no\.?|#|:)?\s*(\d+)\b/i;
const BOILERPLATE_BODIES = Object.freeze([
  /^the contractor shall perform the work in accordance with (?:the )?contract documents\.?$/i,
  /^work shall be performed in a (?:skillful and )?workmanlike manner\.?$/i,
  /^see attached specifications\.?$/i,
  /^as per the contract documents\.?$/i,
  /^this section (?:is )?intentionally left blank\.?$/i,
  /^the work includes all labor, materials,? equipment, and services required to complete the work\.?$/i,
  /^the contractor shall comply with all applicable laws(?:, rules, and regulations)?\.?$/i,
]);

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function hexDigest(value) {
  return String(value || "").replace(/^sha256:/i, "").toLowerCase();
}

function looksLikeHtmlText(text) {
  const head = String(text || "").replace(/^\uFEFF/, "").trimStart().slice(0, 64).toLowerCase();
  return head.startsWith("<!doctype html")
    || head.startsWith("<html")
    || head.startsWith("<head")
    || head.startsWith("<body");
}

export function stripContacts(text) {
  EMAIL_RE.lastIndex = 0;
  PHONE_RE.lastIndex = 0;
  const kept = [];
  for (const line of String(text || "").split("\n")) {
    EMAIL_RE.lastIndex = 0;
    PHONE_RE.lastIndex = 0;
    let cleaned = line.replace(EMAIL_RE, "").replace(PHONE_RE, "");
    cleaned = cleaned.replace(CONTACT_TAIL_RE, "");
    cleaned = cleaned.replace(/[ \t]{2,}/g, " ").trim();
    if (!cleaned || CONTACT_LINE_RE.test(cleaned)) continue;
    kept.push(cleaned);
  }
  return kept.join("\n").trim();
}

function isScopeSection(section) {
  if (!section || typeof section !== "object") return false;
  if (section.id === "scope-specifications") return true;
  return SCOPE_LABEL_RE.test(`${section.label || ""} ${section.anchor || ""}`);
}

function labeledRound(label) {
  const match = ROUND_RE.exec(String(label || ""));
  return match ? match[1] : null;
}

function addendumNumber(label) {
  const match = ADDENDUM_RE.exec(String(label || ""));
  return match ? Number(match[1]) : null;
}

function scopeBody(published) {
  const lines = String(published || "").split("\n").map((line) => line.trim()).filter(Boolean);
  return lines
    .filter((line) => !SCOPE_HEADING_RE.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function isBoilerplate(published) {
  const body = scopeBody(published);
  if (!body) return true;
  return BOILERPLATE_BODIES.some((pattern) => pattern.test(body));
}

function pageSpan(section, row) {
  const span = section?.pdf_pages;
  if (!Array.isArray(span) || span.length !== 2) return null;
  const [start, end] = span;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return null;
  if (Number.isInteger(row?.page_count) && end > row.page_count) return null;
  return [start, end];
}

function extractionFor(row, extractions) {
  const wanted = hexDigest(row?.sha256);
  if (!/^[a-f0-9]{64}$/.test(wanted)) return null;
  const sameBytes = extractions.filter((extraction) => hexDigest(extraction?.extraction_key?.sha256) === wanted);
  // Staging can hold older extractions of the same bytes, for example pre-OCR.
  return sameBytes.find((extraction) => ["extractor", "pdf_library", "ontology_version", "rules_version"]
    .every((field) => extraction.extraction_key[field] === row.extraction_key?.[field]))
    || sameBytes[0] || null;
}

function abstention(row, section, reason, rfpId) {
  const span = Array.isArray(section?.pdf_pages) ? section.pdf_pages : null;
  return {
    rfp_id: String(rfpId),
    document_id: String(row?.document_id || ""),
    section_id: String(section?.id || ""),
    reason,
    ...(span ? { pdf_pages: [span[0], span[1]] } : {}),
  };
}

function decideSection({ shard, row, section, extractions, maxAddendum }) {
  const rfpId = String(shard?.subject?.rfp_id || "");
  if (!isScopeSection(section)) return null;
  if (section.standing !== "solicitation") {
    return { abstention: abstention(row, section, "wrong_standing", rfpId) };
  }
  const round = labeledRound(row?.label);
  const subjectRound = String(shard?.subject?.round_label || "");
  if (round && subjectRound && round !== subjectRound) {
    return { abstention: abstention(row, section, "wrong_round", rfpId) };
  }
  const addendum = addendumNumber(row?.label);
  if (/\bsuperseded\b/i.test(String(row?.label || "")) || (addendum != null && maxAddendum != null && addendum < maxAddendum)) {
    return { abstention: abstention(row, section, "superseded_addendum", rfpId) };
  }
  const extraction = extractionFor(row, extractions);
  if (!extraction) return { abstention: abstention(row, section, "missing_bytes", rfpId) };
  const receiptId = extraction?.extraction_receipt?.document_id;
  if (typeof receiptId === "string" && receiptId && receiptId !== String(row.document_id)) {
    return { abstention: abstention(row, section, "wrong_parent", rfpId) };
  }
  const span = pageSpan(section, row);
  if (!span) return { abstention: abstention(row, section, "wrong_parent", rfpId) };
  const [start, end] = span;
  const byPage = new Map((extraction.pages || []).map((page) => [page.page_number, page]));
  const pages = [];
  for (let number = start; number <= end; number += 1) {
    const page = byPage.get(number);
    if (!page) return { abstention: abstention(row, section, "missing_bytes", rfpId) };
    if (page.content_hash && hexDigest(page.content_hash) !== hexDigest(row.sha256)) {
      return { abstention: abstention(row, section, "wrong_parent", rfpId) };
    }
    pages.push(page);
  }
  if (pages.some((page) => looksLikeHtmlText(page.text))) {
    return { abstention: abstention(row, section, "html_response", rfpId) };
  }
  if (pages.some((page) => page.ocr_required === true)) {
    return { abstention: abstention(row, section, "image_only", rfpId) };
  }
  const published = stripContacts(pages.map((page) => String(page.text || "")).join("\n"));
  if (!/[A-Za-z]{3,}/.test(scopeBody(published))) {
    return { abstention: abstention(row, section, pages.some((page) => page.ocr_required === true) ? "image_only" : "boilerplate", rfpId) };
  }
  if (isBoilerplate(published)) return { abstention: abstention(row, section, "boilerplate", rfpId) };
  if (Buffer.byteLength(published) > MAX_WORK_EXTRACT_BYTES) {
    return { abstention: abstention(row, section, "oversized", rfpId) };
  }
  const officialUrl = typeof row.official_url === "string" && row.official_url.startsWith("https://")
    ? row.official_url
    : null;
  return {
    entry: {
      rfp_id: rfpId,
      document_id: String(row.document_id),
      document_label: String(row.label || ""),
      document_sha256: hexDigest(row.sha256),
      ...(officialUrl ? { official_url: officialUrl } : {}),
      round_label: subjectRound,
      standing: "solicitation",
      section_id: String(section.id),
      section_label: String(section.label || ""),
      pdf_pages: [start, end],
      page: start,
      anchor: String(section.anchor || ""),
      text: published,
      text_sha256: sha256Hex(published),
      ...(pages.some((page) => extraction.ocr_applied_pages?.includes(page.page_number)) ? { text_source: "ocr" } : {}),
      revision: {
        round_label: subjectRound,
        document_id: String(row.document_id),
        document_sha256: hexDigest(row.sha256),
        section_id: String(section.id),
        pdf_pages: [start, end],
      },
    },
  };
}

function compareIds(left, right) {
  const leftNum = /^\d+$/.test(left);
  const rightNum = /^\d+$/.test(right);
  if (leftNum && rightNum && left !== right) return Number(left) - Number(right);
  return String(left).localeCompare(String(right));
}

function compareRecords(left, right) {
  return compareIds(left.rfp_id, right.rfp_id)
    || compareIds(left.document_id, right.document_id)
    || String(left.section_id).localeCompare(String(right.section_id))
    || (left.page || 0) - (right.page || 0);
}

/** Serialize one work index. Callers supply every record; this does not fetch or infer text. */
export function composeProcurementWorkIndex({
  generatedAt,
  entries = [],
  abstentions = [],
  fetchFailed = 0,
} = {}) {
  if (typeof generatedAt !== "string" || !generatedAt.trim()) {
    throw new Error("work index generatedAt is required");
  }
  if (!Number.isInteger(fetchFailed) || fetchFailed < 0) {
    throw new Error("work index fetch_failed must be a non-negative integer");
  }
  const publishedEntries = [...entries].sort(compareRecords);
  const publishedAbstentions = [...abstentions].sort(compareRecords);
  const coverage = {
    eligible: publishedEntries.length + publishedAbstentions.length,
    indexed: publishedEntries.length,
    abstained: publishedAbstentions.length,
    fetch_failed: fetchFailed,
  };
  const index = {
    schema: WORK_INDEX_SCHEMA,
    version: WORK_INDEX_VERSION,
    generated_at: generatedAt,
    coverage,
    entries: publishedEntries,
    abstentions: publishedAbstentions,
  };
  const bytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
  return Object.freeze({
    index,
    bytes,
    sha256: sha256Hex(bytes),
    coverage,
  });
}

/**
 * Build the public work index from parent shards and the extractions already
 * acquired for those documents. `extractions` is an array, or a cache with
 * `forSha(sha256)` that is asked once per row, so no more than one document's
 * reads are held at a time. `generatedAt` is supplied by the caller so the
 * file bytes stay reproducible.
 */
export function buildProcurementWorkIndex({
  shards = [],
  extractions = [],
  failures = [],
  generatedAt,
  retainedDocumentKeys = null,
} = {}) {
  if (typeof generatedAt !== "string" || !generatedAt.trim()) {
    throw new Error("work index generatedAt is required");
  }
  const retained = retainedDocumentKeys instanceof Set
    ? retainedDocumentKeys
    : new Set(retainedDocumentKeys || []);
  const entries = [];
  const abstentions = [];
  for (const shard of shards) {
    const rows = Array.isArray(shard?.rows) ? shard.rows : [];
    const rfpId = String(shard?.subject?.rfp_id || "");
    const addenda = rows.map((row) => addendumNumber(row?.label)).filter((value) => value != null);
    const maxAddendum = addenda.length ? Math.max(...addenda) : null;
    for (const row of rows) {
      if (retained.has(`${rfpId}:${row?.document_id}`)) continue;
      const sections = Array.isArray(row?.sections) ? row.sections : [];
      if (!sections.length) continue;
      const rowExtractions = typeof extractions?.forSha === "function"
        ? (/^[a-f0-9]{64}$/.test(hexDigest(row?.sha256)) ? extractions.forSha(hexDigest(row.sha256)) : [])
        : extractions;
      for (const section of sections) {
        const decision = decideSection({ shard, row, section, extractions: rowExtractions, maxAddendum });
        if (!decision) continue;
        if (decision.entry) entries.push(decision.entry);
        if (decision.abstention) abstentions.push(decision.abstention);
      }
    }
  }
  const fetchFailed = (Array.isArray(failures) ? failures : []).filter((failure) => FETCH_FAILURE_TYPES.has(failure?.type)).length;
  return composeProcurementWorkIndex({ generatedAt, entries, abstentions, fetchFailed });
}

function containsContact(text) {
  EMAIL_RE.lastIndex = 0;
  PHONE_RE.lastIndex = 0;
  return EMAIL_RE.test(text) || PHONE_RE.test(text);
}

/** Reject a work index that does not match its parent shards or that still carries a contact. */
export function assertPublicWorkIndex(index, shards) {
  if (!index || index.schema !== WORK_INDEX_SCHEMA || index.version !== WORK_INDEX_VERSION) {
    throw new Error("work index has an unsupported schema or version");
  }
  if (!Array.isArray(index.entries) || !Array.isArray(index.abstentions)) {
    throw new Error("work index entries and abstentions must be arrays");
  }
  const coverage = index.coverage || {};
  if (coverage.indexed !== index.entries.length || coverage.abstained !== index.abstentions.length) {
    throw new Error("work index coverage does not match its entries");
  }
  if (coverage.eligible !== index.entries.length + index.abstentions.length) {
    throw new Error("work index coverage does not match its entries");
  }
  if (!Number.isInteger(coverage.fetch_failed) || coverage.fetch_failed < 0) {
    throw new Error("work index fetch_failed must be a non-negative integer");
  }
  const byRfp = new Map();
  for (const item of shards) {
    const shard = item?.shard || item;
    const rfpId = String(shard?.subject?.rfp_id || "");
    if (rfpId) byRfp.set(rfpId, shard);
  }
  for (const entry of index.entries) {
    const shard = byRfp.get(String(entry?.rfp_id || ""));
    const row = shard?.rows?.find((candidate) => String(candidate.document_id) === String(entry.document_id));
    if (!shard || !row) {
      throw new Error(`work index entry document_id ${JSON.stringify(entry?.document_id)} is not in parent shard ${JSON.stringify(entry?.rfp_id)}`);
    }
    if (hexDigest(entry.document_sha256) !== hexDigest(row.sha256)) {
      throw new Error(`work index entry document_sha256 does not match parent document ${entry.document_id}`);
    }
    if (entry.standing !== "solicitation" || String(entry.round_label || "") !== String(shard.subject?.round_label || "")) {
      throw new Error(`work index entry standing or round does not match parent ${entry.rfp_id}`);
    }
    const section = (row.sections || []).find((candidate) => candidate.id === entry.section_id);
    if (!section) throw new Error(`work index section ${entry.section_id} is not in parent document ${entry.document_id}`);
    if (!Array.isArray(entry.pdf_pages) || entry.pdf_pages[0] !== section.pdf_pages?.[0] || entry.pdf_pages[1] !== section.pdf_pages?.[1]) {
      throw new Error(`work index page range does not match parent section ${entry.section_id}`);
    }
    if (!Number.isInteger(entry.page) || entry.page < entry.pdf_pages[0] || entry.page > entry.pdf_pages[1]) {
      throw new Error(`work index page locator is outside ${entry.section_id}`);
    }
    if (typeof entry.text !== "string" || !entry.text.trim()) throw new Error("work index text is empty");
    if (Buffer.byteLength(entry.text) > MAX_WORK_EXTRACT_BYTES) throw new Error("work index text exceeds the size bound");
    if (entry.text_sha256 !== sha256Hex(entry.text)) throw new Error("work index text_sha256 does not match the text");
    EMAIL_RE.lastIndex = 0;
    PHONE_RE.lastIndex = 0;
    if (containsContact(entry.text)) throw new Error("work index text still contains a contact");
    const revision = entry.revision || {};
    if (revision.document_id !== entry.document_id || hexDigest(revision.document_sha256) !== hexDigest(entry.document_sha256)) {
      throw new Error("work index revision does not match its document");
    }
    if (revision.round_label !== entry.round_label || revision.section_id !== entry.section_id) {
      throw new Error("work index revision does not match its section");
    }
  }
  for (const item of index.abstentions) {
    if (!ABSTENTION_REASONS.includes(item?.reason)) {
      throw new Error(`work index abstention reason ${JSON.stringify(item?.reason)} is not recognized`);
    }
    const shard = byRfp.get(String(item?.rfp_id || ""));
    const row = shard?.rows?.find((candidate) => String(candidate.document_id) === String(item.document_id));
    if (!shard || !row) {
      throw new Error(`work index abstention document_id ${JSON.stringify(item?.document_id)} is not in parent shard ${JSON.stringify(item?.rfp_id)}`);
    }
    if (item.section_id && !(row.sections || []).some((section) => section.id === item.section_id)) {
      throw new Error(`work index abstention section ${item.section_id} is not in parent document ${item.document_id}`);
    }
  }
}
