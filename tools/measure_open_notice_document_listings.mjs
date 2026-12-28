#!/usr/bin/env node
/**
 * Read-only measure of the public file list on open City Record solicitations.
 *
 * Fetches the public open list, the public PASSPort RFx dump, and the Navigator
 * page for each round that already matches on PIN, title and dates. For each
 * listed file it reads the body up to the published byte cap and, for a PDF,
 * counts pages with pdfinfo. A file over the cap is listed and not read.
 * One request at a time, with a pause between them. Bodies are not retained.
 * Every remote request (text fetches and file HEAD/GET) runs under a bounded
 * deadline that covers the full body consumption; a request that exceeds the
 * deadline is aborted, its reader cancelled, and the acquisition fails closed
 * with a sanitized phase diagnostic instead of waiting indefinitely.
 * The local pdfinfo page count runs under its own short deadline: a count that
 * does not finish, is killed, cannot start or exits non-zero is abandoned, the
 * file stays listed with an unknown page count, and the abandonment is counted
 * in the measurement summary.
 *
 * Offline: --notices <json> --rfx <dump-or-json> --navigator-dir <dir of rfp_id.html>
 *
 * --out writes the artifact; the measurement summary (counts, samples and the
 * fetch log) is written beside it unless --summary-out names another path, so
 * a scheduled publisher can keep the request log in ignored scratch space
 * instead of the served tree.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { PASSPORT_FETCH_HEADERS } from "../worker/src/passport.mjs";
import { RFX_DATA_URL, parseRfxDump } from "../worker/src/lib/passport_parse.mjs";
import { OFFLINE_MAX_DOCUMENT_BYTES, navigatorUrlForRfpId } from "../warehouse/lib/open_notice_navigator_listing.mjs";
import {
  buildOpenNoticeDocumentListings,
  cityRecordNoticeUrl,
} from "./lib/open_notice_document_listing.mjs";

const OPEN_LIST_URL = "https://cityscroll.org/data/money_open_solicitations.json";
const PAUSE_MS = 1200;
const CITY_RECORD_PAUSE_MS = 250;
const DEFAULT_MAX_CACHE_AGE_DAYS = 30;
const DEFAULT_REQUEST_TIMEOUT_MS = 240_000;
const CANCEL_GRACE_MS = 5_000;
const DEFAULT_PDF_PAGE_COUNT_TIMEOUT_MS = 20_000;
const PDF_PAGE_COUNT_TIMEOUT_ENV = "OPEN_NOTICE_PDFINFO_TIMEOUT_MS";
// pdfinfo prints a few hundred bytes of metadata; anything larger is not a page count.
const PDF_PAGE_COUNT_MAX_BUFFER_BYTES = 1024 * 1024;
const OBSERVATION_CACHE_SCHEMA = "cityscroll.open_notice_document_observation.v1";

function headersForUrl(url) {
  return String(url || "").startsWith("https://a856-cityrecord.nyc.gov/")
    ? { "user-agent": "cityscroll-civic-observer/1.0" }
    : PASSPORT_FETCH_HEADERS;
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1] || null;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function contentTypeForFileKind(kind) {
  if (kind === "pdf") return "application/pdf";
  if (kind === "spreadsheet") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (kind === "word") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (kind === "other") return "application/octet-stream";
  return null;
}

function isNonPdfWithKnownSize(observation, fileName) {
  if (!Number.isInteger(observation?.size_bytes) || observation.size_bytes < 0) return false;
  const type = String(observation?.content_type || "").toLowerCase();
  const filename = String(observation?.filename || fileName || "").toLowerCase();
  const isPdf = type.includes("pdf") || filename.endsWith(".pdf");
  if (isPdf) return false;
  return (
    type.includes("spreadsheet")
    || type.includes("excel")
    || filename.endsWith(".xlsx")
    || filename.endsWith(".xls")
    || type.includes("wordprocessing")
    || filename.endsWith(".docx")
    || filename.endsWith(".doc")
  );
}

export function isCompleteObservation(entry, { maxDocumentBytes = OFFLINE_MAX_DOCUMENT_BYTES } = {}) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.access_required === true) return true;
  if (entry.oversize === true) {
    return Number.isInteger(entry.max_document_bytes) && entry.max_document_bytes >= maxDocumentBytes;
  }
  if (!Number.isInteger(entry.size_bytes) || entry.size_bytes < 0) return false;
  if (isNonPdfWithKnownSize(entry, entry.filename)) return true;
  const type = String(entry.content_type || "").toLowerCase();
  const filename = String(entry.filename || "").toLowerCase();
  if (type.includes("pdf") || filename.endsWith(".pdf")) {
    return Number.isInteger(entry.page_count) && entry.page_count >= 0;
  }
  return Boolean(entry.content_type);
}

function isLikelyLoginRedirectLocation(location) {
  return /(?:\/Visitor\/LogIn|\/login\b|\/logon\b|\/signin\b)/i.test(String(location || ""));
}

function isLegacyCityRecordLoginStub(file) {
  return String(file?.official_url || "").startsWith("https://a856-cityrecord.nyc.gov/Search/GetFile")
    && file?.size_bytes === 185
    && file?.page_state === "not_measured";
}

export function isFreshObservation(entry, { nowMs = Date.now(), maxAgeDays = DEFAULT_MAX_CACHE_AGE_DAYS } = {}) {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) return true;
  const observedMs = Date.parse(entry?.observed_at || "");
  if (!Number.isFinite(observedMs)) return false;
  return (nowMs - observedMs) <= maxAgeDays * 86_400_000;
}

export function loadObservationsFromArtifact(artifactPath) {
  const map = new Map();
  if (!artifactPath || !existsSync(artifactPath)) return map;
  try {
    const doc = JSON.parse(readFileSync(artifactPath, "utf8"));
    const observedAt = doc?.observed_at || null;
    for (const entry of doc?.notices || []) {
      for (const file of entry?.coverage?.documents_listed?.data?.files || []) {
        if (!file?.document_id || !file?.official_url) continue;
        if (isLegacyCityRecordLoginStub(file)) continue;
        if (file.access_state === "login_required") {
          map.set(String(file.document_id), {
            document_id: String(file.document_id),
            official_url: file.official_url,
            observed_at: observedAt,
            size_bytes: null,
            content_type: null,
            filename: file.name || null,
            access_required: true,
          });
          continue;
        }
        if (file.size_state !== "measured" && file.page_state !== "oversize") continue;
        const pageDone = file.page_state === "measured"
          || file.page_state === "not_applicable"
          || file.page_state === "oversize";
        if (!pageDone) continue;
        map.set(String(file.document_id), {
          document_id: String(file.document_id),
          official_url: file.official_url,
          observed_at: observedAt,
          size_bytes: file.size_bytes ?? null,
          content_type: contentTypeForFileKind(file.file_kind),
          filename: file.name || null,
          ...(Number.isInteger(file.page_count) ? { page_count: file.page_count } : {}),
          ...(file.page_state === "oversize" ? { oversize: true } : {}),
        });
      }
    }
  } catch {
    // A missing or corrupt prior artifact simply falls back to live observation.
  }
  return map;
}

export function loadObservationCache(cachePath) {
  const map = new Map();
  if (!cachePath || !existsSync(cachePath)) return map;
  const raw = readFileSync(cachePath, "utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record?.document_id && record?.official_url) {
        map.set(String(record.document_id), record);
      }
    } catch {
      // Ignore malformed trailing lines from interrupted runs.
    }
  }
  return map;
}

export function loadPriorObservations({ cachePath = null, artifactPath = null } = {}) {
  const merged = loadObservationsFromArtifact(artifactPath);
  for (const [id, record] of loadObservationCache(cachePath)) {
    merged.set(id, record);
  }
  return merged;
}

export function appendObservationRecord(cachePath, record) {
  if (!cachePath) return;
  mkdirSync(path.dirname(path.resolve(cachePath)), { recursive: true });
  appendFileSync(cachePath, `${JSON.stringify({ schema: OBSERVATION_CACHE_SCHEMA, ...record })}\n`, "utf8");
}

export function resolveDefaultObservationCachePath(env = process.env) {
  const warehouseRoot = env.CITYSCROLL_WAREHOUSE_ROOT;
  if (!warehouseRoot) return null;
  return path.join(warehouseRoot, "cache", "open_notice_document_observations.jsonl");
}

/**
 * Sanitized deadline failure: phase, public url and budget only. Never carries
 * request headers, response bodies or stacks into logs or observations.
 */
export class AcquisitionDeadlineError extends Error {
  constructor(phase, url, timeoutMs) {
    super(`acquisition deadline after ${timeoutMs} ms during ${phase}`);
    this.name = "AcquisitionDeadlineError";
    this.phase = phase;
    this.url = url;
    this.timeout_ms = timeoutMs;
  }
}

const DEADLINE_FIRED = Symbol("deadline-fired");

function isDeadlineEnabled(timeoutMs) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0;
}

/**
 * One abort signal and one shared deadline for a single remote request,
 * covering the fetch itself and full body consumption. race() bounds each
 * awaited step; clear() disarms the timer exactly once when the request scope
 * ends so a completed request never leaves a pending timer behind.
 */
function startDeadline({ timeoutMs, phase, url }) {
  const controller = new AbortController();
  if (!isDeadlineEnabled(timeoutMs)) {
    return {
      signal: controller.signal,
      race: (promise) => promise,
      clear: () => {
        if (!controller.signal.aborted) controller.abort();
      },
    };
  }
  let rejectDeadline;
  const fired = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  fired.catch(() => {}); // raced steps consume the rejection; never surface it unhandled
  let deadlineFired = false;
  // The timer is ref'd on purpose: while a request is in flight the process
  // must wait for its deadline rather than exit early with an incomplete
  // acquisition. clear() disarms it the moment the request scope ends.
  const timer = setTimeout(() => {
    deadlineFired = true;
    controller.abort();
    rejectDeadline(DEADLINE_FIRED);
  }, timeoutMs);
  return {
    signal: controller.signal,
    race: async (promise, racePhase = phase) => {
      try {
        return await Promise.race([promise, fired]);
      } catch (error) {
        // A real abort-aware fetch can reject with its own AbortError the
        // moment the deadline aborts the signal, winning the race ahead of
        // DEADLINE_FIRED. Once the deadline has fired every rejection from
        // this request scope is the deadline, never an ordinary fetch error.
        if (error === DEADLINE_FIRED || deadlineFired) {
          throw new AcquisitionDeadlineError(racePhase, url, timeoutMs);
        }
        throw error;
      }
    },
    clear: () => {
      clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
    },
  };
}

async function withRequestDeadline({ timeoutMs, phase, url }, work) {
  const deadline = startDeadline({ timeoutMs, phase, url });
  try {
    return await work(deadline);
  } finally {
    deadline.clear();
  }
}

// Best-effort reader cleanup: a stalled cancel must never hold the acquisition.
async function cancelBounded(reader, graceMs = CANCEL_GRACE_MS) {
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => reader.cancel()),
      new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
  } catch {
    // The deadline already failed this acquisition; cleanup is best-effort.
  } finally {
    clearTimeout(timer);
  }
}

function isDeadlineFailure(error) {
  return error instanceof AcquisitionDeadlineError;
}

function deadlineObservation(error) {
  return {
    size_bytes: null,
    content_type: null,
    filename: null,
    acquisition_error: { phase: error.phase, timeout_ms: error.timeout_ms },
  };
}

function deadlineLogEntry(now, url, method, error) {
  return {
    at: now().toISOString(),
    url,
    method,
    status: 0,
    error: "acquisition_deadline",
    phase: error.phase,
    timeout_ms: error.timeout_ms,
  };
}

async function fetchText(url, headers, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  return withRequestDeadline({ timeoutMs, phase: "text", url }, async (deadline) => {
    const response = await deadline.race(fetchImpl(url, { redirect: "manual", headers, signal: deadline.signal }));
    const text = await deadline.race(response.text(), "body");
    return { status: response.status, text, bytes: Buffer.byteLength(text) };
  });
}

function loadRfx(file) {
  const text = readFileSync(file, "utf8");
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : parsed.rows;
  }
  return parseRfxDump(text);
}

function parsePdfPageCountTimeoutMs(raw, option) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${option} must be an integer in milliseconds between 1 and 2147483647`);
  }
  return value;
}

function resolvePdfPageCountTimeoutMs() {
  const raw = process.env[PDF_PAGE_COUNT_TIMEOUT_ENV];
  return raw ? parsePdfPageCountTimeoutMs(raw, PDF_PAGE_COUNT_TIMEOUT_ENV) : DEFAULT_PDF_PAGE_COUNT_TIMEOUT_MS;
}

function pdfPageCount(input, { timeoutMs, onAbandoned }) {
  const isFilePath = typeof input === "string";
  const result = spawnSync("pdfinfo", [isFilePath ? input : "-"], {
    ...(isFilePath ? {} : { input }),
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: PDF_PAGE_COUNT_MAX_BUFFER_BYTES,
    stdio: [isFilePath ? "ignore" : "pipe", "pipe", "ignore"],
  });
  let reason;
  if (result.error?.code === "ETIMEDOUT") reason = "timeout";
  else if (result.error) reason = "spawn_error";
  else if (result.signal) reason = "signal";
  else if (result.status !== 0) reason = "exit_status";
  if (reason) {
    onAbandoned(reason);
    return null;
  }
  const match = result.stdout.match(/^Pages:\s+(\d+)/m);
  return match ? Number(match[1]) : null;
}

function filenameFromDisposition(value) {
  const match = String(value || "").match(/filename\*?=(?:UTF-8''|"?)([^";]+)"?/i);
  return match ? decodeURIComponent(match[1].replace(/"/g, "")) : null;
}

export async function readBoundedToFile(response, deadline, { maxDocumentBytes = OFFLINE_MAX_DOCUMENT_BYTES, tmpDir } = {}) {
  const filePath = path.join(tmpDir, "document.bin");
  const reader = response.body?.getReader();
  const sigChunks = [];
  let sigLen = 0;
  const recordSig = (buf) => {
    if (sigLen >= 5 || buf.length === 0) return;
    const take = Math.min(5 - sigLen, buf.length);
    sigChunks.push(buf.subarray(0, take));
    sigLen += take;
  };
  if (!reader) {
    const bytes = Buffer.from(await deadline.race(response.arrayBuffer(), "body"));
    if (bytes.length > maxDocumentBytes) {
      return { filePath: null, length: bytes.length, isPdf: false, oversize: true };
    }
    writeFileSync(filePath, bytes);
    return {
      filePath,
      length: bytes.length,
      isPdf: bytes.subarray(0, 5).toString() === "%PDF-",
      oversize: false,
    };
  }
  const fd = openSync(filePath, "w");
  let length = 0;
  let closed = false;
  const closeFd = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  try {
    while (true) {
      const { done, value } = await deadline.race(reader.read(), "body");
      if (done) break;
      const chunk = Buffer.from(value);
      length += chunk.length;
      if (length > maxDocumentBytes) {
        closeFd();
        await cancelBounded(reader);
        return { filePath: null, length, isPdf: false, oversize: true };
      }
      recordSig(chunk);
      let written = 0;
      while (written < chunk.length) {
        written += writeSync(fd, chunk, written, chunk.length - written);
      }
    }
    closeFd();
    const sig = sigLen > 0 ? Buffer.concat(sigChunks, sigLen).toString() : "";
    return { filePath, length, isPdf: sig === "%PDF-", oversize: false };
  } catch (error) {
    closeFd();
    await cancelBounded(reader);
    throw error;
  }
}

export async function observeListedFiles(artifact, log, {
  priorObservations = new Map(),
  cachePath = null,
  forceReobserve = false,
  maxCacheAgeDays = DEFAULT_MAX_CACHE_AGE_DAYS,
  pauseMs = PAUSE_MS,
  fetchImpl = fetch,
  pdfPageCountImpl = pdfPageCount,
  now = () => new Date(),
  stats = null,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  pdfPageCountTimeoutMs = resolvePdfPageCountTimeoutMs(),
  maxDocumentBytes = OFFLINE_MAX_DOCUMENT_BYTES,
} = {}) {
  const pageCountTimeoutMs = parsePdfPageCountTimeoutMs(pdfPageCountTimeoutMs, "pdfPageCountTimeoutMs");
  const observations = {};
  const files = [];
  for (const entry of artifact.notices) {
    for (const file of entry.coverage.documents_listed.data.files || []) {
      if (Object.prototype.hasOwnProperty.call(observations, file.document_id)) continue;
      observations[file.document_id] = null;
      files.push(file);
    }
  }
  const nowMs = now().getTime();
  let reused = 0;
  let fetched = 0;
  let skippedBodyNonPdf = 0;
  let deadlineFailures = 0;
  let pageCountAbandoned = 0;

  for (const file of files) {
    const cached = !forceReobserve ? priorObservations.get(String(file.document_id)) : null;
    if (
      cached
      && cached.official_url === file.official_url
      && isCompleteObservation(cached, { maxDocumentBytes })
      && isFreshObservation(cached, { nowMs, maxAgeDays: maxCacheAgeDays })
    ) {
      observations[file.document_id] = {
        size_bytes: cached.size_bytes ?? null,
        content_type: cached.content_type ?? null,
        filename: cached.filename ?? null,
        ...(Number.isInteger(cached.page_count) ? { page_count: cached.page_count } : {}),
        ...(cached.oversize === true ? { oversize: true, max_document_bytes: cached.max_document_bytes } : {}),
        ...(cached.access_required === true ? { access_required: true } : {}),
      };
      reused += 1;
      continue;
    }

    if (pauseMs > 0) await sleep(pauseMs);
    process.stderr.write(`observe ${file.document_id}\n`);
    fetched += 1;
    const reqHeaders = headersForUrl(file.official_url);
    let head;
    try {
      head = await withRequestDeadline(
        { timeoutMs: requestTimeoutMs, phase: "head", url: file.official_url },
        (deadline) => deadline.race(fetchImpl(file.official_url, {
          method: "HEAD",
          redirect: "manual",
          headers: reqHeaders,
          signal: deadline.signal,
        })),
      );
    } catch (error) {
      if (!isDeadlineFailure(error)) throw error;
      // Fail closed: the stalled HEAD leaves the file unmeasured and uncached,
      // then the acquisition moves on to the next listed file.
      deadlineFailures += 1;
      observations[file.document_id] = deadlineObservation(error);
      log.push(deadlineLogEntry(now, file.official_url, "HEAD", error));
      continue;
    }
    const isRedirect = head.status >= 300 && head.status < 400;
    const redirectLocation = isRedirect ? (head.headers.get("location") || "") : "";
    const loginRequired = isRedirect && isLikelyLoginRedirectLocation(redirectLocation);
    const declared = head.status === 200 ? Number.parseInt(head.headers.get("content-length") || "", 10) : Number.NaN;
    const observation = loginRequired
      ? { size_bytes: null, content_type: null, filename: null, access_required: true }
      : {
        size_bytes: head.status === 200 && Number.isInteger(declared) && declared > 0 ? declared : null,
        content_type: head.status === 200 ? head.headers.get("content-type") : null,
        filename: head.status === 200 ? filenameFromDisposition(head.headers.get("content-disposition")) : null,
      };
    log.push({
      at: now().toISOString(), url: file.official_url, method: "HEAD", status: head.status,
      bytes: observation.size_bytes,
      ...(loginRequired ? { access_required: true, location: redirectLocation } : {}),
    });
    const declaredOversize = head.status === 200 && Number.isInteger(declared) && declared > maxDocumentBytes;
    if (head.status === 200 && !declaredOversize) {
      if (isNonPdfWithKnownSize(observation, file.name)) {
        skippedBodyNonPdf += 1;
      } else {
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "open-notice-pdf-"));
        try {
          let bodyResult;
          try {
            bodyResult = await withRequestDeadline(
              { timeoutMs: requestTimeoutMs, phase: "get", url: file.official_url },
              async (deadline) => {
                const body = await deadline.race(fetchImpl(file.official_url, {
                  redirect: "manual",
                  headers: reqHeaders,
                  signal: deadline.signal,
                }), "get");
                if (body.status !== 200) return { body, read: null };
                return { body, read: await readBoundedToFile(body, deadline, { maxDocumentBytes, tmpDir }) };
              },
            );
          } catch (error) {
            if (!isDeadlineFailure(error)) throw error;
            // Fail closed: discard the HEAD-declared fields and any partial body;
            // the timed-out acquisition is unmeasured and never cached.
            deadlineFailures += 1;
            observations[file.document_id] = deadlineObservation(error);
            log.push(deadlineLogEntry(now, file.official_url, "GET", error));
            continue;
          }
          const { body, read } = bodyResult;
          if (body.status === 200) {
            log.push({
              at: now().toISOString(), url: file.official_url, method: "GET", status: body.status,
              bytes: read.oversize ? null : read.length, oversize: read.oversize,
            });
            if (read.oversize) {
              observation.oversize = true;
              observation.max_document_bytes = maxDocumentBytes;
              observation.size_bytes = Number.isInteger(declared) ? declared : null;
            } else if (read.filePath) {
              observation.size_bytes = read.length;
              if (read.isPdf) {
                const pageInput = pdfPageCountImpl === pdfPageCount
                  ? read.filePath
                  : readFileSync(read.filePath);
                observation.page_count = pdfPageCountImpl(pageInput, {
                  timeoutMs: pageCountTimeoutMs,
                  // The file stays listed with its measured bytes and an unknown
                  // page count; it is not cached, so a later run counts it again.
                  onAbandoned: (reason) => {
                    pageCountAbandoned += 1;
                    log.push({
                      at: now().toISOString(),
                      url: file.official_url,
                      method: "LOCAL",
                      status: 0,
                      error: "page_count_abandoned",
                      phase: "page_count",
                      reason,
                      timeout_ms: pageCountTimeoutMs,
                    });
                  },
                });
              }
            }
          } else {
            if (body.status >= 300 && body.status < 400 && isLikelyLoginRedirectLocation(body.headers.get("location") || "")) {
              observation.size_bytes = null;
              observation.content_type = null;
              observation.access_required = true;
            }
            log.push({ at: now().toISOString(), url: file.official_url, method: "GET", status: body.status, bytes: null });
          }
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    } else if (declaredOversize) {
      observation.oversize = true;
      observation.max_document_bytes = maxDocumentBytes;
    }
    observations[file.document_id] = observation;
    if ((head.status === 200 || loginRequired) && isCompleteObservation(observation, { maxDocumentBytes })) {
      appendObservationRecord(cachePath, {
        document_id: String(file.document_id),
        official_url: file.official_url,
        observed_at: now().toISOString(),
        ...observation,
      });
    }
  }

  if (stats && typeof stats === "object") {
    Object.assign(stats, {
      total_unique_files: files.length,
      reused,
      fetched,
      skipped_body_non_pdf: skippedBodyNonPdf,
      deadline_failures: deadlineFailures,
      page_count_abandoned: pageCountAbandoned,
      cache_path: cachePath,
      force_reobserve: forceReobserve,
    });
  }
  return observations;
}

function loadNavigatorDir(dir) {
  const pages = {};
  if (!dir) return pages;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".html")) continue;
    pages[name.slice(0, -".html".length)] = readFileSync(path.join(dir, name), "utf8");
  }
  return pages;
}

async function main() {
  const out = arg("--out");
  const noticesPath = arg("--notices");
  const rfxPath = arg("--rfx");
  const navigatorDir = arg("--navigator-dir");
  const cityRecordDir = arg("--city-record-dir");
  const skipCityRecord = hasFlag("--skip-city-record");
  const cityRecordPauseArg = arg("--city-record-pause-ms");
  const cityRecordPauseMs = cityRecordPauseArg != null ? Number(cityRecordPauseArg) : CITY_RECORD_PAUSE_MS;
  const pauseArg = arg("--pause-ms");
  const filePauseMs = pauseArg != null ? Number(pauseArg) : PAUSE_MS;
  const requestTimeoutArg = arg("--request-timeout-ms");
  const requestTimeoutMs = requestTimeoutArg != null ? Number(requestTimeoutArg) : DEFAULT_REQUEST_TIMEOUT_MS;
  // Fail fast: an invalid timeout must never silently disable the deadline.
  if (requestTimeoutArg != null && !isDeadlineEnabled(requestTimeoutMs)) {
    process.stderr.write(
      `--request-timeout-ms must be a positive finite number, got ${JSON.stringify(requestTimeoutArg)}\n`,
    );
    process.exit(1);
  }
  const pdfPageCountTimeoutArg = arg("--pdfinfo-timeout-ms");
  let pdfPageCountTimeoutMs;
  try {
    pdfPageCountTimeoutMs = pdfPageCountTimeoutArg != null
      ? parsePdfPageCountTimeoutMs(pdfPageCountTimeoutArg, "--pdfinfo-timeout-ms")
      : resolvePdfPageCountTimeoutMs();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  const cachePath = arg("--observation-cache") || resolveDefaultObservationCachePath();
  const forceReobserve = hasFlag("--force-reobserve");
  const maxCacheAgeArg = arg("--max-cache-age-days");
  const maxCacheAgeDays = maxCacheAgeArg != null ? Number(maxCacheAgeArg) : DEFAULT_MAX_CACHE_AGE_DAYS;
  const maxDocumentBytesArg = arg("--max-document-bytes");
  const maxDocumentBytes = maxDocumentBytesArg != null ? Number.parseInt(maxDocumentBytesArg, 10) : OFFLINE_MAX_DOCUMENT_BYTES;
  if (maxDocumentBytesArg != null && (!Number.isInteger(maxDocumentBytes) || maxDocumentBytes < 1024 * 1024)) {
    process.stderr.write(`--max-document-bytes must be an integer >= 1048576, got ${JSON.stringify(maxDocumentBytesArg)}\n`);
    process.exit(1);
  }
  const log = [];
  const observationCacheStats = {};
  let cityRecordDeadlineFailures = 0;
  let noticesDoc;
  let rows;
  let rfxFailure = null;
  if (noticesPath && rfxPath) {
    noticesDoc = JSON.parse(readFileSync(noticesPath, "utf8"));
    rows = loadRfx(rfxPath);
  } else {
    const open = await fetchText(OPEN_LIST_URL, undefined, { timeoutMs: requestTimeoutMs });
    log.push({ at: new Date().toISOString(), url: OPEN_LIST_URL, status: open.status, bytes: open.bytes });
    if (open.status !== 200) throw new Error(`open list HTTP ${open.status}`);
    noticesDoc = JSON.parse(open.text);
    const rfx = await fetchText(RFX_DATA_URL, PASSPORT_FETCH_HEADERS, { timeoutMs: requestTimeoutMs });
    log.push({ at: new Date().toISOString(), url: RFX_DATA_URL, status: rfx.status, bytes: rfx.bytes });
    if (rfx.status !== 200) rfxFailure = `rfx-http-${rfx.status}`;
    else rows = parseRfxDump(rfx.text);
  }
  const notices = noticesDoc.notices || [];
  const asOf = noticesDoc.open_as_of;
  const pages = loadNavigatorDir(navigatorDir);
  const cityRecordPages = loadNavigatorDir(cityRecordDir);
  if (!rfxPath) {
    const preview = buildOpenNoticeDocumentListings({
      notices,
      rfxRows: rows || [],
      navigatorByRfpId: {},
      asOf,
      rfxFailure,
    });
    const wanted = new Set();
    for (const entry of preview.notices) {
      const record = entry.coverage.documents_listed;
      if (record.data.reason_code === "navigator_not_observed" && record.data.rfp_id) wanted.add(record.data.rfp_id);
    }
    let first = true;
    for (const rfpId of [...wanted].sort()) {
      if (!first) await sleep(filePauseMs);
      first = false;
      const url = navigatorUrlForRfpId(rfpId);
      const result = await fetchText(url, PASSPORT_FETCH_HEADERS, { timeoutMs: requestTimeoutMs });
      log.push({ at: new Date().toISOString(), url, status: result.status, bytes: result.bytes });
      pages[rfpId] = result.status === 200 ? result.text : { ok: false, failure: `navigator-http-${result.status}` };
    }
    if (!skipCityRecord && !rfxFailure && rows?.length) {
      const afterPassport = buildOpenNoticeDocumentListings({
        notices,
        rfxRows: rows || [],
        navigatorByRfpId: pages,
        cityRecordByRequestId: cityRecordPages,
        asOf,
        rfxFailure,
      });
      const fallbackIds = afterPassport.notices
        .filter((entry) => entry.coverage.documents_listed.state !== "available")
        .map((entry) => entry.request_id)
        .filter((id) => id && !Object.prototype.hasOwnProperty.call(cityRecordPages, id));
      let firstCr = true;
      for (const requestId of fallbackIds) {
        if (!firstCr && cityRecordPauseMs > 0) await sleep(cityRecordPauseMs);
        firstCr = false;
        const url = cityRecordNoticeUrl(requestId);
        try {
          const result = await fetchText(url, headersForUrl(url), { timeoutMs: requestTimeoutMs });
          log.push({ at: new Date().toISOString(), url, status: result.status, bytes: result.bytes });
          if (result.status === 200) cityRecordPages[requestId] = result.text;
        } catch (error) {
          if (isDeadlineFailure(error)) {
            // Fail closed: a stalled fallback page is a deadline failure with
            // a sanitized diagnostic, never an ordinary fetch error the run
            // can swallow and still report success.
            cityRecordDeadlineFailures += 1;
            log.push(deadlineLogEntry(() => new Date(), url, "GET", error));
            continue;
          }
          log.push({ at: new Date().toISOString(), url, status: 0, error: String(error?.message || error) });
        }
      }
    }
  }
  const listed = buildOpenNoticeDocumentListings({
    notices,
    rfxRows: rows || [],
    navigatorByRfpId: pages,
    cityRecordByRequestId: cityRecordPages,
    asOf,
    observedAt: new Date().toISOString(),
    rfxFailure,
  });
  const priorObservations = rfxPath
    ? new Map()
    : loadPriorObservations({ cachePath, artifactPath: out });
  const fileObservations = rfxPath
    ? {}
    : await observeListedFiles(listed, log, {
      priorObservations,
      cachePath,
      forceReobserve,
      maxCacheAgeDays,
      pauseMs: filePauseMs,
      stats: observationCacheStats,
      requestTimeoutMs,
      pdfPageCountTimeoutMs,
      maxDocumentBytes,
    });
  const artifact = buildOpenNoticeDocumentListings({
    notices,
    rfxRows: rows || [],
    navigatorByRfpId: pages,
    cityRecordByRequestId: cityRecordPages,
    fileObservations,
    asOf,
    observedAt: listed.observed_at,
    rfxFailure,
    maxDocumentBytes,
  });
  const summary = {
    schema: artifact.schema,
    state: artifact.state,
    as_of: artifact.as_of,
    observed_at: artifact.observed_at,
    open_notice_generated_at: noticesDoc.generated_at || null,
    rfx_rows: rows?.length ?? 0,
    coverage: artifact.documents_listed_coverage,
    ...(Object.keys(observationCacheStats).length ? { observation_cache: observationCacheStats } : {}),
    samples: {},
    fetch_log: log,
  };
  for (const entry of artifact.notices) {
    const code = entry.coverage.documents_listed.state === "available"
      ? "available"
      : entry.coverage.documents_listed.data.reason_code;
    summary.samples[code] = summary.samples[code] || [];
    if (summary.samples[code].length >= 5) continue;
    summary.samples[code].push({
      request_id: entry.request_id,
      rfp_id: entry.coverage.documents_listed.data.rfp_id,
      file_count: entry.coverage.documents_listed.data.file_count || 0,
      file_names: (entry.coverage.documents_listed.data.files || []).slice(0, 3).map((file) => file.name),
    });
  }
  const text = JSON.stringify(out ? artifact : summary, null, 1) + "\n";
  if (out) {
    const summaryOut = arg("--summary-out") || `${out}.summary.json`;
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    writeFileSync(out, JSON.stringify(artifact));
    mkdirSync(path.dirname(path.resolve(summaryOut)), { recursive: true });
    writeFileSync(summaryOut, JSON.stringify(summary, null, 1) + "\n");
    process.stdout.write(`${summary.state} available ${summary.coverage.available} of ${summary.coverage.open_notices}\n`);
  } else {
    process.stdout.write(text);
  }
  // Fail closed: a deadline-bound acquisition never reports a complete success.
  const deadlineFailures = Number(observationCacheStats.deadline_failures || 0) + cityRecordDeadlineFailures;
  if (deadlineFailures > 0) {
    process.stderr.write(
      `acquisition incomplete: ${deadlineFailures} request(s) exceeded the ${requestTimeoutMs} ms request deadline\n`,
    );
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
