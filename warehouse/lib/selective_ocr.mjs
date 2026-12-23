/**
 * Selective, bounded offline OCR for scanned high-signal solicitation PDF pages.
 *
 * Strictly skips drawings, blueprints, photos, sign-in/attendance sheets,
 * presentations, generic PASSPort vendor guides, and environmental survey
 * appendices. Permanently caches OCR page text by document SHA-256 so repeated
 * runs never re-OCR the same page. A failed page is counted, retried by later
 * runs, and given up after MAX_OCR_PAGE_FAILURES.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SELECTIVE_OCR_SCHEMA = "cityscroll.selective_ocr_cache.v2";
export const SELECTIVE_OCR_EXTRACTOR_SUFFIX = "+selective_ocr.v2";
export const DEFAULT_OCR_MAX_NEW_PAGES_PER_DOCUMENT = 500;
export const DEFAULT_OCR_TIMEOUT_MS = 45_000;
export const DEFAULT_OCR_MIN_TEXT_CHARS = 20;
export const MAX_OCR_PAGE_FAILURES = 3;
export const MAX_CONSECUTIVE_OCR_FAILURES = 3;

const SKIP_LABEL_RE =
  /\b(?:drawings?|plans?|blueprints?|photos?|photographs?|sign[-\s]*in|attendance(?:\s+(?:sheet|list))?|how\s+to\s+find|responding\s+to\s+rfx|vendor\s+account|job\s+aid|survey\s+report|asbestos|lead\s+paint|vendor\s+guides?|presentations?)\b/i;

/** Write through a sibling temporary file, so a killed run never leaves a partial cache file. */
export function writeCacheFile(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

/** Parse one JSON cache file; one that does not parse is deleted and read as null. */
export function readCacheFile(file, { onDiscard = () => {} } = {}) {
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    rmSync(file, { force: true });
    onDiscard();
    return null;
  }
}

/**
 * Decide which scanned pages of a PDF should undergo offline OCR.
 * Pure, deterministic gate: never OCRs drawings/photos/sign-in sheets/guides.
 */
export function selectOcrCandidatePages({
  label = "",
  ocrRequiredPages = [],
} = {}) {
  const cleanLabel = String(label || "").trim();
  const normalizedPages = [...new Set(
    (Array.isArray(ocrRequiredPages) ? ocrRequiredPages : [])
      .filter((p) => Number.isInteger(p) && p > 0),
  )].sort((a, b) => a - b);

  if (normalizedPages.length === 0) {
    return Object.freeze({ eligible: false, reason: "no_ocr_required_pages", pages: Object.freeze([]) });
  }
  if (SKIP_LABEL_RE.test(cleanLabel.replaceAll("_", " "))) {
    return Object.freeze({ eligible: false, reason: "skipped_low_signal_label", pages: Object.freeze([]) });
  }
  return Object.freeze({
    eligible: true,
    reason: "not_low_signal_label",
    pages: Object.freeze(normalizedPages),
  });
}

function resolveBinary(preferred, fallbacks) {
  for (const candidate of [preferred, ...fallbacks].filter(Boolean)) {
    if (candidate.startsWith("/") && existsSync(candidate)) return candidate;
  }
  return preferred;
}

function defaultPdftoppmBin() {
  return resolveBinary("pdftoppm", ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"]);
}

function defaultTesseractBin() {
  return resolveBinary("tesseract", ["/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract", "/usr/bin/tesseract"]);
}

/** Throw when either OCR tool cannot be run, naming the missing one. */
export function assertOcrBinariesAvailable({
  pdftoppmBin = defaultPdftoppmBin(),
  tesseractBin = defaultTesseractBin(),
  execImpl = execFileSync,
} = {}) {
  for (const [tool, bin, versionFlag] of [["pdftoppm", pdftoppmBin, "-v"], ["tesseract", tesseractBin, "--version"]]) {
    try {
      execImpl(bin, [versionFlag], { timeout: DEFAULT_OCR_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      throw new Error(`OCR requires ${tool}, but \`${bin} ${versionFlag}\` failed: ${error.message}`);
    }
  }
}

/**
 * Render one PDF page to PNG via pdftoppm and extract text via tesseract.
 */
export function ocrSinglePdfPage({
  pdfPath,
  pageNumber,
  pdftoppmBin = defaultPdftoppmBin(),
  tesseractBin = defaultTesseractBin(),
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
    if (!existsSync(pngPath)) throw new Error(`pdftoppm produced no image for page ${pageNumber}`);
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
 * without mutating the input object. A page counts as OCR-applied only when
 * OCR added to its text, and it keeps the text layer it had as text_layer_text.
 */
export function mergeOcrPagesIntoExtraction(extraction, ocrTextByPage, { minChars = DEFAULT_OCR_MIN_TEXT_CHARS } = {}) {
  const ocrMap = ocrTextByPage instanceof Map
    ? ocrTextByPage
    : new Map(Object.entries(ocrTextByPage || {}).map(([k, v]) => [Number(k), String(v || "")]));
  if (ocrMap.size === 0 || !Array.isArray(extraction?.pages)) {
    return { extraction, ocrPagesApplied: 0 };
  }
  const appliedPages = [];
  const pages = extraction.pages.map((page) => {
    const pno = page.page_number;
    if (!ocrMap.has(pno)) return page;
    const ocrText = ocrMap.get(pno).trim();
    const existingText = String(page.text || "").trim();
    // OCR that adds nothing leaves the page as the text layer had it.
    if (ocrText.length <= existingText.length) return { ...page, ocr_attempted: true };
    appliedPages.push(pno);
    const combined = existingText && !ocrText.includes(existingText) ? `${existingText}\n${ocrText}` : ocrText;
    const textLength = combined.length;
    return {
      ...page,
      text: combined,
      text_layer_text: String(page.text || ""),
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
      ocr_applied_pages: appliedPages.sort((a, b) => a - b),
    },
    ocrPagesApplied: appliedPages.length,
  };
}

/**
 * Run selective OCR on a PDF buffer, reusing a permanent SHA-256 cache on disk.
 * `maxNewPages`, `shouldContinue`, and a streak of failures defer pages to a
 * later call; cached pages are always merged.
 */
export function runSelectiveOcrOnPdf({
  pdfBytes,
  sha256,
  label,
  extraction,
  cacheDir = null,
  maxNewPages = DEFAULT_OCR_MAX_NEW_PAGES_PER_DOCUMENT,
  shouldContinue = () => true,
  ocrPageImpl = ocrSinglePdfPage,
  timeoutMs = DEFAULT_OCR_TIMEOUT_MS,
}) {
  const decision = selectOcrCandidatePages({
    label,
    // The page extractor flags individual pages and publishes no summary list.
    ocrRequiredPages: extraction?.ocr_required_pages
      ?? (extraction?.pages || []).filter((page) => page.ocr_required === true).map((page) => page.page_number),
  });
  if (!decision.eligible) {
    return {
      // Caches are keyed by file bytes, so a skip that came from the label must not be kept under them.
      extraction: decision.reason === "skipped_low_signal_label" ? { ...extraction, ocr_label_skipped: true } : extraction,
      decision,
      ocrPagesExecuted: 0,
      ocrPagesFailed: [],
      ocrPagesDeferred: [],
      ocrPagesGivenUp: [],
      cacheFilesDiscarded: 0,
      cacheHit: false,
    };
  }

  const cacheFile = cacheDir && sha256 ? path.join(cacheDir, `${sha256}.ocr.json`) : null;
  let cachedPages = {};
  let failedAttempts = {};
  let cacheFilesDiscarded = 0;
  if (cacheFile && existsSync(cacheFile)) {
    const parsed = readCacheFile(cacheFile, { onDiscard: () => { cacheFilesDiscarded += 1; } });
    if (parsed?.schema === SELECTIVE_OCR_SCHEMA && (parsed.sha256 ?? sha256) === sha256 && parsed.pages && typeof parsed.pages === "object") {
      cachedPages = { ...parsed.pages };
      failedAttempts = { ...parsed.failed_attempts };
    }
  }
  // Saved page by page so an interrupted run keeps what it has read.
  const saveCache = () => {
    if (!cacheFile) return;
    writeCacheFile(cacheFile, `${JSON.stringify({
      schema: SELECTIVE_OCR_SCHEMA,
      sha256,
      pages: cachedPages,
      ...(Object.keys(failedAttempts).length ? { failed_attempts: failedAttempts } : {}),
    }, null, 2)}\n`);
  };

  const failuresOf = (pageNumber) => failedAttempts[String(pageNumber)] || 0;
  const isGivenUp = (pageNumber) => failuresOf(pageNumber) >= MAX_OCR_PAGE_FAILURES;
  const unreadPages = decision.pages.filter((p) => !Object.hasOwn(cachedPages, String(p)));
  const openPages = unreadPages.filter((p) => !isGivenUp(p));
  const missingPages = [
    ...openPages.filter((p) => failuresOf(p) === 0),
    ...openPages.filter((p) => failuresOf(p) > 0),
  ];
  let ocrPagesExecuted = 0;
  let consecutiveFailures = 0;
  const ocrPagesFailed = [];
  const ocrPagesDeferred = [];

  if (missingPages.length > 0 && pdfBytes && pdfBytes.length > 0) {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-ocr-pdf-"));
    try {
      const pdfPath = path.join(tmpDir, "source.pdf");
      writeFileSync(pdfPath, pdfBytes);
      for (const pageNumber of missingPages) {
        if (
          consecutiveFailures >= MAX_CONSECUTIVE_OCR_FAILURES
          || ocrPagesExecuted + ocrPagesFailed.length >= maxNewPages
          || !shouldContinue()
        ) {
          ocrPagesDeferred.push(pageNumber);
          continue;
        }
        let text;
        try {
          text = ocrPageImpl({ pdfPath, pageNumber, timeoutMs });
        } catch {
          ocrPagesFailed.push(pageNumber);
          consecutiveFailures += 1;
          failedAttempts[String(pageNumber)] = failuresOf(pageNumber) + 1;
          saveCache();
          continue;
        }
        cachedPages[String(pageNumber)] = text;
        delete failedAttempts[String(pageNumber)];
        ocrPagesExecuted += 1;
        consecutiveFailures = 0;
        saveCache();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    ocrPagesDeferred.push(...missingPages);
  }
  ocrPagesFailed.sort((a, b) => a - b);
  ocrPagesDeferred.sort((a, b) => a - b);

  const selectedTextMap = new Map();
  for (const pageNumber of decision.pages) {
    if (Object.hasOwn(cachedPages, String(pageNumber))) {
      selectedTextMap.set(pageNumber, cachedPages[String(pageNumber)]);
    }
  }
  const merged = mergeOcrPagesIntoExtraction(extraction, selectedTextMap);
  return {
    extraction: {
      ...merged.extraction,
      ocr_pending_pages: [...ocrPagesFailed, ...ocrPagesDeferred].filter((p) => !isGivenUp(p)).sort((a, b) => a - b),
    },
    decision,
    ocrPagesExecuted,
    ocrPagesFailed,
    ocrPagesDeferred,
    ocrPagesGivenUp: unreadPages.filter(isGivenUp),
    cacheFilesDiscarded,
    cacheHit: missingPages.length === 0 && selectedTextMap.size > 0,
  };
}
