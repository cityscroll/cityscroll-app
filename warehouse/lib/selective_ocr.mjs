/**
 * Selective, bounded offline OCR for scanned high-signal solicitation PDF pages.
 *
 * Strictly skips drawings, blueprints, photos, sign-in/attendance sheets,
 * generic PASSPort vendor guides, and environmental survey appendices.
 * Permanently caches OCR page text by document SHA-256 so repeated runs
 * never re-OCR the same PDF.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SELECTIVE_OCR_SCHEMA = "cityscroll.selective_ocr_cache.v1";
export const DEFAULT_OCR_MAX_PAGES = 30;
export const DEFAULT_OCR_TIMEOUT_MS = 45_000;
export const DEFAULT_OCR_MIN_TEXT_CHARS = 20;

const SKIP_LABEL_RE =
  /\b(?:drawings?|plans?|blueprints?|photos?|photographs?|sign[-\s]*in|attendance(?:\s+(?:sheet|list))?|how\s+to\s+find|responding\s+to\s+rfx|vendor\s+account|job\s+aid|survey\s+report|asbestos|lead\s+paint|presentation\s+slides?)\b/i;

const ALLOW_LABEL_RE =
  /\b(?:adden[a-z]{0,4}m|postponement|notice\s+to\s+bidders|schedule\s*[ab]|bid\s+book(?:let)?|contract\s+book|solicitation|rfi|rfp|ifb|pre[-\s]*bid|q\s*&\s*a|questions?\s+and\s+answers?|rider|instructions?|amendment|pre-solicitation|bid\s+package|invitation\s+for\s+bid|supplemental\s+document|specifications?|specs|terms|project\s+manual|m\/?wbe|bond|insurance|pla|apprentice|qualification|volume\s*\d+)\b/i;

/**
 * Decide which scanned pages of a PDF should undergo offline OCR.
 * Pure, deterministic gate: never OCRs drawings/photos/sign-in sheets/guides.
 */
export function selectOcrCandidatePages({
  label = "",
  ocrRequiredPages = [],
  maxPages = DEFAULT_OCR_MAX_PAGES,
} = {}) {
  const cleanLabel = String(label || "").trim();
  const normalizedPages = [...new Set(
    (Array.isArray(ocrRequiredPages) ? ocrRequiredPages : [])
      .filter((p) => Number.isInteger(p) && p > 0),
  )].sort((a, b) => a - b);

  if (normalizedPages.length === 0) {
    return Object.freeze({ eligible: false, reason: "no_ocr_required_pages", pages: Object.freeze([]) });
  }
  if (SKIP_LABEL_RE.test(cleanLabel)) {
    return Object.freeze({ eligible: false, reason: "skipped_low_signal_label", pages: Object.freeze([]) });
  }
  if (!ALLOW_LABEL_RE.test(cleanLabel)) {
    return Object.freeze({ eligible: false, reason: "label_not_high_signal", pages: Object.freeze([]) });
  }
  const cap = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : DEFAULT_OCR_MAX_PAGES;
  return Object.freeze({
    eligible: true,
    reason: "high_signal_document",
    pages: Object.freeze(normalizedPages.slice(0, cap)),
  });
}

function resolveBinary(preferred, fallbacks) {
  for (const candidate of [preferred, ...fallbacks].filter(Boolean)) {
    if (candidate.startsWith("/") && existsSync(candidate)) return candidate;
  }
  return preferred;
}

/**
 * Render one PDF page to PNG via pdftoppm and extract text via tesseract.
 */
export function ocrSinglePdfPage({
  pdfPath,
  pageNumber,
  pdftoppmBin = resolveBinary("pdftoppm", ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"]),
  tesseractBin = resolveBinary("tesseract", ["/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract", "/usr/bin/tesseract"]),
  timeoutMs = DEFAULT_OCR_TIMEOUT_MS,
  dpi = 200,
}) {
  const workDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-ocr-"));
  try {
    const outPrefix = path.join(workDir, "page");
    execFileSync(
      pdftoppmBin,
      ["-png", "-r", String(dpi), "-f", String(pageNumber), "-l", String(pageNumber), "-singlefile", pdfPath, outPrefix],
      { timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] },
    );
    const pngPath = `${outPrefix}.png`;
    if (!existsSync(pngPath)) return "";
    const text = execFileSync(
      tesseractBin,
      ["stdin", "stdout", "--psm", "6"],
      { input: readFileSync(pngPath), encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] },
    );
    return String(text || "").replace(/\r\n?/g, "\n").trim();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Merge OCR'd page text into an existing seqra_document_extraction payload
 * without mutating the input object.
 */
export function mergeOcrPagesIntoExtraction(extraction, ocrTextByPage, { minChars = DEFAULT_OCR_MIN_TEXT_CHARS } = {}) {
  const ocrMap = ocrTextByPage instanceof Map
    ? ocrTextByPage
    : new Map(Object.entries(ocrTextByPage || {}).map(([k, v]) => [Number(k), String(v || "")]));
  if (ocrMap.size === 0 || !Array.isArray(extraction?.pages)) {
    return { extraction, ocrPagesApplied: 0 };
  }
  let ocrPagesApplied = 0;
  const pages = extraction.pages.map((page) => {
    const pno = page.page_number;
    if (!ocrMap.has(pno)) return page;
    ocrPagesApplied += 1;
    const ocrText = ocrMap.get(pno).trim();
    const existingText = String(page.text || "").trim();
    const combined = ocrText.length > existingText.length
      ? (existingText && !ocrText.includes(existingText) ? `${existingText}\n${ocrText}` : ocrText)
      : existingText;
    const textLength = combined.length;
    return {
      ...page,
      text: combined,
      text_length: textLength,
      ocr_attempted: true,
      ocr_required: textLength < minChars,
    };
  });
  const pagesWithText = pages.filter((p) => Number(p.text_length || 0) >= minChars).length;
  const ocrRequiredPages = pages.filter((p) => p.ocr_required === true).map((p) => p.page_number);
  return {
    extraction: {
      ...extraction,
      pages,
      pages_with_text: pagesWithText,
      ocr_required_pages: ocrRequiredPages,
      ocr_applied_pages: [...ocrMap.keys()].sort((a, b) => a - b),
    },
    ocrPagesApplied,
  };
}

/**
 * Run selective OCR on a PDF buffer, reusing a permanent SHA-256 cache on disk.
 */
export function runSelectiveOcrOnPdf({
  pdfBytes,
  sha256,
  label,
  extraction,
  cacheDir = null,
  maxPages = DEFAULT_OCR_MAX_PAGES,
  ocrPageImpl = ocrSinglePdfPage,
  timeoutMs = DEFAULT_OCR_TIMEOUT_MS,
}) {
  const decision = selectOcrCandidatePages({
    label,
    ocrRequiredPages: extraction?.ocr_required_pages || [],
    maxPages,
  });
  if (!decision.eligible) {
    return { extraction, decision, ocrPagesExecuted: 0, cacheHit: false };
  }

  const cacheFile = cacheDir && sha256 ? path.join(cacheDir, `${sha256}.ocr.json`) : null;
  let cachedPages = {};
  if (cacheFile && existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (parsed?.schema === SELECTIVE_OCR_SCHEMA && parsed.pages && typeof parsed.pages === "object") {
        cachedPages = { ...parsed.pages };
      }
    } catch {
      cachedPages = {};
    }
  }

  const missingPages = decision.pages.filter((p) => !Object.hasOwn(cachedPages, String(p)));
  let ocrPagesExecuted = 0;

  if (missingPages.length > 0 && pdfBytes && pdfBytes.length > 0) {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-ocr-pdf-"));
    try {
      const pdfPath = path.join(tmpDir, "source.pdf");
      writeFileSync(pdfPath, pdfBytes);
      for (const pageNumber of missingPages) {
        try {
          cachedPages[String(pageNumber)] = ocrPageImpl({ pdfPath, pageNumber, timeoutMs });
          ocrPagesExecuted += 1;
        } catch {
          cachedPages[String(pageNumber)] = "";
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    if (cacheFile) {
      mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeFileSync(
        cacheFile,
        `${JSON.stringify({ schema: SELECTIVE_OCR_SCHEMA, sha256, pages: cachedPages }, null, 2)}\n`,
      );
    }
  }

  const selectedTextMap = new Map();
  for (const pageNumber of decision.pages) {
    if (Object.hasOwn(cachedPages, String(pageNumber))) {
      selectedTextMap.set(pageNumber, cachedPages[String(pageNumber)]);
    }
  }
  const merged = mergeOcrPagesIntoExtraction(extraction, selectedTextMap);
  return {
    extraction: merged.extraction,
    decision,
    ocrPagesExecuted,
    cacheHit: missingPages.length === 0 && selectedTextMap.size > 0,
  };
}
