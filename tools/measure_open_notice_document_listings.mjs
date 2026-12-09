#!/usr/bin/env node
/**
 * Read-only measure of the public file list on open City Record solicitations.
 *
 * Fetches the public open list, the public PASSPort RFx dump, and the Navigator
 * page for each round that already matches on PIN, title and dates. For each
 * listed file it reads the body up to the published byte cap and, for a PDF,
 * counts pages with pdfinfo. A file over the cap is listed and not read.
 * One request at a time, with a pause between them. Bodies are not retained.
 *
 * Offline: --notices <json> --rfx <dump-or-json> --navigator-dir <dir of rfp_id.html>
 *
 * --out writes the artifact; the measurement summary (counts, samples and the
 * fetch log) is written beside it unless --summary-out names another path, so
 * a scheduled publisher can keep the request log in ignored scratch space
 * instead of the served tree.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { PASSPORT_FETCH_HEADERS } from "../worker/src/passport.mjs";
import { RFX_DATA_URL, parseRfxDump } from "../worker/src/lib/passport_parse.mjs";
import { MAX_DOCUMENT_BYTES, navigatorUrlForRfpId } from "../warehouse/lib/navigator_rfx_documents.mjs";
import {
  buildOpenNoticeDocumentListings,
  cityRecordNoticeUrl,
} from "./lib/open_notice_document_listing.mjs";

const OPEN_LIST_URL = "https://cityscroll.org/data/money_open_solicitations.json";
const PAUSE_MS = 1200;
const CITY_RECORD_PAUSE_MS = 250;
const DEFAULT_MAX_CACHE_AGE_DAYS = 30;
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

export function isCompleteObservation(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.access_required === true) return true;
  if (entry.oversize === true) return true;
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

async function fetchText(url, headers) {
  const response = await fetch(url, { redirect: "manual", headers });
  const text = await response.text();
  return { status: response.status, text, bytes: Buffer.byteLength(text) };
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

function pdfPageCount(bytes) {
  const result = spawnSync("pdfinfo", ["-"], { input: bytes });
  if (result.status !== 0) return null;
  const match = Buffer.from(result.stdout || "").toString("utf8").match(/^Pages:\s+(\d+)/m);
  return match ? Number(match[1]) : null;
}

function filenameFromDisposition(value) {
  const match = String(value || "").match(/filename\*?=(?:UTF-8''|"?)([^";]+)"?/i);
  return match ? decodeURIComponent(match[1].replace(/"/g, "")) : null;
}

async function readBounded(response) {
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return { bytes, oversize: bytes.length > MAX_DOCUMENT_BYTES };
  }
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    length += chunk.length;
    if (length > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      return { bytes: null, oversize: true };
    }
    chunks.push(chunk);
  }
  return { bytes: Buffer.concat(chunks, length), oversize: false };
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
} = {}) {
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

  for (const file of files) {
    const cached = !forceReobserve ? priorObservations.get(String(file.document_id)) : null;
    if (
      cached
      && cached.official_url === file.official_url
      && isCompleteObservation(cached)
      && isFreshObservation(cached, { nowMs, maxAgeDays: maxCacheAgeDays })
    ) {
      observations[file.document_id] = {
        size_bytes: cached.size_bytes ?? null,
        content_type: cached.content_type ?? null,
        filename: cached.filename ?? null,
        ...(Number.isInteger(cached.page_count) ? { page_count: cached.page_count } : {}),
        ...(cached.oversize === true ? { oversize: true } : {}),
        ...(cached.access_required === true ? { access_required: true } : {}),
      };
      reused += 1;
      continue;
    }

    if (pauseMs > 0) await sleep(pauseMs);
    process.stderr.write(`observe ${file.document_id}\n`);
    fetched += 1;
    const reqHeaders = headersForUrl(file.official_url);
    const head = await fetchImpl(file.official_url, { method: "HEAD", redirect: "manual", headers: reqHeaders });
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
    const declaredOversize = head.status === 200 && Number.isInteger(declared) && declared > MAX_DOCUMENT_BYTES;
    if (head.status === 200 && !declaredOversize) {
      if (isNonPdfWithKnownSize(observation, file.name)) {
        skippedBodyNonPdf += 1;
      } else {
        const body = await fetchImpl(file.official_url, { redirect: "manual", headers: reqHeaders });
        if (body.status === 200) {
          const read = await readBounded(body);
          log.push({
            at: now().toISOString(), url: file.official_url, method: "GET", status: body.status,
            bytes: read.bytes?.length ?? null, oversize: read.oversize,
          });
          if (read.oversize) {
            observation.oversize = true;
            observation.size_bytes = Number.isInteger(declared) ? declared : null;
          } else if (read.bytes) {
            observation.size_bytes = read.bytes.length;
            if (read.bytes.subarray(0, 5).toString() === "%PDF-") observation.page_count = pdfPageCountImpl(read.bytes);
          }
        } else {
          if (body.status >= 300 && body.status < 400 && isLikelyLoginRedirectLocation(body.headers.get("location") || "")) {
            observation.size_bytes = null;
            observation.content_type = null;
            observation.access_required = true;
          }
          log.push({ at: now().toISOString(), url: file.official_url, method: "GET", status: body.status, bytes: null });
        }
      }
    } else if (declaredOversize) {
      observation.oversize = true;
    }
    observations[file.document_id] = observation;
    if ((head.status === 200 || loginRequired) && isCompleteObservation(observation)) {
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
  const cachePath = arg("--observation-cache") || resolveDefaultObservationCachePath();
  const forceReobserve = hasFlag("--force-reobserve");
  const maxCacheAgeArg = arg("--max-cache-age-days");
  const maxCacheAgeDays = maxCacheAgeArg != null ? Number(maxCacheAgeArg) : DEFAULT_MAX_CACHE_AGE_DAYS;
  const log = [];
  const observationCacheStats = {};
  let noticesDoc;
  let rows;
  let rfxFailure = null;
  if (noticesPath && rfxPath) {
    noticesDoc = JSON.parse(readFileSync(noticesPath, "utf8"));
    rows = loadRfx(rfxPath);
  } else {
    const open = await fetchText(OPEN_LIST_URL);
    log.push({ at: new Date().toISOString(), url: OPEN_LIST_URL, status: open.status, bytes: open.bytes });
    if (open.status !== 200) throw new Error(`open list HTTP ${open.status}`);
    noticesDoc = JSON.parse(open.text);
    const rfx = await fetchText(RFX_DATA_URL, PASSPORT_FETCH_HEADERS);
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
      const result = await fetchText(url, PASSPORT_FETCH_HEADERS);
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
          const result = await fetchText(url, headersForUrl(url));
          log.push({ at: new Date().toISOString(), url, status: result.status, bytes: result.bytes });
          if (result.status === 200) cityRecordPages[requestId] = result.text;
        } catch (error) {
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
