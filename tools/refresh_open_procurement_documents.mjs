#!/usr/bin/env node

/**
 * Automated, bounded solicitation document refresh for corroborated open notices.
 *
 * Reads site/data/open_notice_document_listings.json to find every currently open
 * City Record solicitation whose PASSPort Navigator round is strictly bound,
 * observes its public files in bounded batches (reusing persistent extraction and
 * fact-projection caches under --staging-dir), preserves existing pinned shards
 * and optional section-text indexes (e.g. rfx-37728, rfx-38439), keeps a prior
 * verified reading when the same file is fetched again and extraction fails,
 * and atomically validates and publishes the merged read model via
 * publishProcurementDocuments.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_DOCUMENT_BYTES,
  MAX_TARGET_RFX_IDS,
  OFFLINE_MAX_DOCUMENT_BYTES,
  NAVIGATOR_DOCUMENT_SCHEMA,
  NAVIGATOR_MANIFEST_SCHEMA,
  boundedHttpGet,
  createExtractionDiskCache,
  createNavigatorObservationState,
  isAllowedCityRecordDocumentUrl,
  isAllowedNavigatorDocumentUrl,
  isAllowedNavigatorUrl,
  observeCityRecordNoticeDocuments,
  observeNavigatorRfxDocuments,
  rereadPublishedShard,
} from "../warehouse/lib/navigator_rfx_documents.mjs";
import {
  NAVIGATOR_DOCUMENT_FACTS_VERSION,
  classifySubmissionChannel,
  pagesInRow,
} from "../warehouse/lib/navigator_rfx_document_facts.mjs";
import {
  WORK_INDEX_RELATIVE_PATH,
  WORK_INDEX_SCHEMA,
  WORK_INDEX_VERSION,
  buildProcurementWorkIndex,
  composeProcurementWorkIndex,
} from "../warehouse/lib/navigator_rfx_work_index.mjs";
import { documentReaderStatus, readDocument, readingToExtraction, requireDocumentOcr } from "../warehouse/lib/document_reader.mjs";
import { notePublisherReading, reconcileCorpusHandoff } from "../warehouse/lib/document_corpus_handoff.mjs";
import { readCacheFile, writeCacheFile } from "../warehouse/lib/json_cache_file.mjs";
import { DEFAULT_TIER2_MODEL, extractTier2VerifiedFromPages, recheckPublishedTier2Row } from "../warehouse/lib/tier2_document_facts.mjs";
import { PASSPORT_FETCH_HEADERS } from "../worker/src/passport.mjs";
import { RFX_DATA_URL, parseRfxDump } from "../worker/src/lib/passport_parse.mjs";
import {
  publishProcurementDocuments,
  readProcurementDocumentPublication,
  shardPathForId,
} from "./publish_procurement_documents.mjs";

import { channelKeyFor, releaseKeyFor, validateReleaseManifest } from "../worker/src/lib/data_plane_manifest.mjs";
import { runWithConcurrency } from "./lib/data_release_files.mjs";
import { isDatasetGitRetired } from "./lib/r2_dataset_retirement.mjs";
import { withTempDir } from "./lib/with_temp_dir.mjs";
import { assertProductionWriterAuthority, createCloudflareR2ApiStore } from "./publish_data_release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_LISTINGS = path.join(ROOT, "site/data/open_notice_document_listings.json");
const DEFAULT_SITE_DATA_DIR = path.join(ROOT, "site/data");
const DEFAULT_STAGING_DIR = path.join(ROOT, ".artifacts/procurement-documents-staging");
const DEFAULT_SUMMARY_OUT = path.join(ROOT, ".artifacts/open-procurement-documents-summary.json");
const DEFAULT_ONTOLOGY_VERSION = "procurement-documents.v1";
const DEFAULT_RULES_VERSION = NAVIGATOR_DOCUMENT_FACTS_VERSION;
const DEFAULT_MAX_TARGETS = 1000;
const DEFAULT_PAUSE_MS = 400;
export const DEFAULT_OFFLINE_MAX_DOCUMENT_BYTES = OFFLINE_MAX_DOCUMENT_BYTES;
export const DEFAULT_OCR_RUN_SECONDS = 1200;
const DEFAULT_OCR_MAX_NEW_PAGES_PER_DOCUMENT = 500;
// Fetching published files again for a re-read stops after this long. What is left waits for the next run.
export const DEFAULT_REREAD_FETCH_SECONDS = 900;

const STAGING_DIR_ENV = "CITYSCROLL_PROCUREMENT_DOCUMENTS_STAGING_DIR";

// Lets a scheduler whose checkout is rebuilt keep the caches somewhere durable.
function defaultStagingDir() {
  const configured = process.env[STAGING_DIR_ENV];
  if (!configured) return DEFAULT_STAGING_DIR;
  if (!path.isAbsolute(configured)) {
    throw new Error(`${STAGING_DIR_ENV} must be an absolute path, got ${JSON.stringify(configured)}`);
  }
  return configured;
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function countBy(items, keyOf) {
  const counts = {};
  for (const item of items) counts[keyOf(item)] = (counts[keyOf(item)] || 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function parseArgs(argv) {
  const options = {
    listingsPath: DEFAULT_LISTINGS,
    siteDataDir: DEFAULT_SITE_DATA_DIR,
    stagingDir: null,
    summaryOut: DEFAULT_SUMMARY_OUT,
    maxTargets: DEFAULT_MAX_TARGETS,
    pauseMs: DEFAULT_PAUSE_MS,
    maxDocumentBytes: DEFAULT_OFFLINE_MAX_DOCUMENT_BYTES,
    rfxDumpPath: null,
    enableOcr: false,
    ocrMaxPages: DEFAULT_OCR_MAX_NEW_PAGES_PER_DOCUMENT,
    ocrRunSeconds: DEFAULT_OCR_RUN_SECONDS,
    rereadFetchSeconds: DEFAULT_REREAD_FETCH_SECONDS,
    tier2OllamaUrl: null,
    tier2Model: DEFAULT_TIER2_MODEL,
    tier2MaxExistingFacts: 4,
    tier2LeadsOut: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--enable-ocr") {
      options.enableOcr = true;
    } else if (arg === "--ocr-max-pages" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--ocr-max-pages must be a positive integer, got ${JSON.stringify(value)}`);
      }
      options.ocrMaxPages = parsed;
      index += 1;
    } else if (arg === "--ocr-run-seconds" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--ocr-run-seconds must be a positive integer, got ${JSON.stringify(value)}`);
      }
      options.ocrRunSeconds = parsed;
      index += 1;
    } else if (arg === "--reread-fetch-seconds" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--reread-fetch-seconds must be a non-negative integer, got ${JSON.stringify(value)}`);
      }
      options.rereadFetchSeconds = parsed;
      index += 1;
    } else if (arg === "--tier2-ollama-url" && value) {
      options.tier2OllamaUrl = value;
      index += 1;
    } else if (arg === "--tier2-model" && value) {
      options.tier2Model = value;
      index += 1;
    } else if (arg === "--tier2-max-existing-facts" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--tier2-max-existing-facts must be a non-negative integer, got ${JSON.stringify(value)}`);
      }
      options.tier2MaxExistingFacts = parsed;
      index += 1;
    } else if (arg === "--tier2-leads-out" && value) {
      options.tier2LeadsOut = path.resolve(value);
      index += 1;
    } else if (arg === "--listings" && value) {
      options.listingsPath = path.resolve(value);
      index += 1;
    } else if (arg === "--site-data-dir" && value) {
      options.siteDataDir = path.resolve(value);
      index += 1;
    } else if (arg === "--staging-dir" && value) {
      options.stagingDir = path.resolve(value);
      index += 1;
    } else if (arg === "--summary-out" && value) {
      options.summaryOut = path.resolve(value);
      index += 1;
    } else if (arg === "--rfx-dump" && value) {
      options.rfxDumpPath = path.resolve(value);
      index += 1;
    } else if (arg === "--max-targets" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--max-targets must be a positive integer, got ${JSON.stringify(value)}`);
      }
      options.maxTargets = parsed;
      index += 1;
    } else if (arg === "--pause-ms" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--pause-ms must be a non-negative integer, got ${JSON.stringify(value)}`);
      }
      options.pauseMs = parsed;
      index += 1;
    } else if (arg === "--max-document-bytes" && value) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1024 * 1024) {
        throw new Error(`--max-document-bytes must be an integer >= 1048576, got ${JSON.stringify(value)}`);
      }
      options.maxDocumentBytes = parsed;
      index += 1;
    } else {
      throw new Error(`unknown or incomplete argument: ${arg}`);
    }
  }
  options.stagingDir ??= defaultStagingDir();
  if (options.tier2OllamaUrl && !options.tier2LeadsOut) {
    throw new Error("--tier2-ollama-url requires --tier2-leads-out <file>. The model pass only writes review leads and does not change published bid-document rows.");
  }
  return options;
}

/**
 * Select corroborated open RFx targets and their notice->subject bindings from
 * an open_notice_document_listings.json payload.
 */
function chooseWithinCap(passportOrder, cityOrder, maxTargets) {
  const chosenPassport = new Set();
  const chosenCity = new Set();
  const limit = Number.isInteger(maxTargets) && maxTargets > 0 ? maxTargets : 0;
  if (passportOrder.length + cityOrder.length <= limit) {
    for (const id of passportOrder) chosenPassport.add(id);
    for (const item of cityOrder) chosenCity.add(item.requestId);
    return { chosenPassport, chosenCity };
  }
  let passportIndex = 0;
  let cityIndex = 0;
  let count = 0;
  let preferPassport = true;
  while (count < limit && (passportIndex < passportOrder.length || cityIndex < cityOrder.length)) {
    const passportRemains = passportIndex < passportOrder.length;
    const cityRemains = cityIndex < cityOrder.length;
    const takePassport = preferPassport ? passportRemains : !cityRemains;
    if (takePassport && passportRemains) {
      chosenPassport.add(passportOrder[passportIndex]);
      passportIndex += 1;
      count += 1;
    } else if (cityRemains) {
      chosenCity.add(cityOrder[cityIndex].requestId);
      cityIndex += 1;
      count += 1;
    } else {
      break;
    }
    preferPassport = !preferPassport;
  }
  return { chosenPassport, chosenCity };
}

export function selectCorroboratedOpenTargets(listingsArtifact, { maxTargets = DEFAULT_MAX_TARGETS } = {}) {
  const notices = Array.isArray(listingsArtifact?.notices) ? listingsArtifact.notices : [];
  const passportOrder = [];
  const cityOrder = [];
  const seenPassport = new Set();
  const seenCity = new Set();
  const pending = [];

  for (const entry of notices) {
    const listed = entry?.coverage?.documents_listed;
    if (listed?.state !== "available") continue;
    const data = listed.data || {};
    const sourceName = listed.source?.name || "passport_navigator_rfx";
    const noticeId = String(entry.notice_id || (entry.request_id ? `notice:${entry.request_id}` : "")).trim();
    if (!/^notice:\d{11}$/.test(noticeId)) continue;
    const basis = Array.isArray(data.basis) ? [...data.basis] : [];

    if (sourceName === "city_record_online") {
      const requestId = noticeId.slice("notice:".length);
      const files = Array.isArray(data.files) ? data.files : [];
      if (!files.length) continue;
      if (!seenCity.has(requestId)) {
        seenCity.add(requestId);
        cityOrder.push({
          requestId,
          shardId: `cr-${requestId}`,
          officialNoticeUrl: data.official_notice_url || `https://a856-cityrecord.nyc.gov/RequestDetail/${requestId}`,
          files,
        });
      }
      pending.push({ noticeId, kind: "city", id: requestId, basis });
      continue;
    }

    const rfpId = String(data.rfp_id || "").trim();
    if (!/^\d{3,}$/.test(rfpId)) continue;
    if (!seenPassport.has(rfpId)) {
      seenPassport.add(rfpId);
      passportOrder.push(rfpId);
    }
    pending.push({ noticeId, kind: "passport", id: rfpId, basis });
  }

  const { chosenPassport, chosenCity } = chooseWithinCap(passportOrder, cityOrder, maxTargets);
  const subjectsByNoticeId = new Map();
  for (const item of pending) {
    if (item.kind === "city") {
      if (!chosenCity.has(item.id)) continue;
      subjectsByNoticeId.set(item.noticeId, {
        rfp_id: `cr-${item.id}`,
        binding: "corroborated",
        basis: item.basis,
      });
      continue;
    }
    if (!chosenPassport.has(item.id)) continue;
    subjectsByNoticeId.set(item.noticeId, {
      rfp_id: item.id,
      binding: "corroborated",
      basis: item.basis,
    });
  }

  return Object.freeze({
    rfpIds: Object.freeze([...chosenPassport].sort((a, b) => Number(a) - Number(b))),
    cityRecordTargets: Object.freeze(
      cityOrder.filter((item) => chosenCity.has(item.requestId)).sort((a, b) => a.requestId.localeCompare(b.requestId)),
    ),
    subjectsByNoticeId,
  });
}

const SPILL_PREFIX = "extractions-spill-";

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// A run that was killed leaves its spill directory behind; nothing in it was ever committed.
function sweepDeadSpillDirs(stagingDir) {
  if (!existsSync(stagingDir)) return;
  for (const entry of readdirSync(stagingDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(SPILL_PREFIX)) continue;
    const pid = Number(entry.name.slice(SPILL_PREFIX.length));
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processIsAlive(pid)) continue;
    rmSync(path.join(stagingDir, entry.name), { recursive: true, force: true });
  }
}

function readCachedJsonFiles(directory, onDiscard) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => readCacheFile(path.join(directory, entry.name), { onDiscard }))
    .filter((entry) => entry !== null);
}

/**
 * Postponement Notice No. N outranks an unnumbered postponement, which outranks
 * Addendum No. N, which outranks the original bid booklet or notice.
 */
export function documentPrecedence(row) {
  const label = String(row?.label || "");
  const postponement = /\bpostponement(?:\s+notice)?(?:\s+(?:no\.?|#)\s*(\d+))?/i.exec(label);
  if (postponement) return { tier: 3, number: postponement[1] ? Number(postponement[1]) : 0 };
  const addendum = /\baddend(?:um|a)(?:\s+(?:no\.?|#)\s*|\s+)(\d+)\b/i.exec(label);
  if (addendum) return { tier: 2, number: Number(addendum[1]) };
  return { tier: 1, number: 0 };
}

function precedenceRank(row) {
  const rank = documentPrecedence(row);
  return rank.tier * 10000 + rank.number;
}

function itemSourceRef(row, item) {
  if (typeof item?.source_ref === "string" && item.source_ref.trim()) return item.source_ref.trim();
  const page = item?.pdf_page;
  if (!Number.isInteger(page) || page < 1) return null;
  const url = typeof row?.official_url === "string" ? row.official_url.trim() : "";
  if (url) return `${url}#page=${page}`;
  const documentId = row?.document_id == null ? "" : String(row.document_id).trim();
  return documentId ? `document:${documentId}#page=${page}` : null;
}

function firstWantedFact(row, wanted) {
  for (const fact of row?.facts || []) {
    if (wanted.has(fact?.id)) return fact;
  }
  return null;
}

/**
 * Document precedence decides between documents. Between two of equal
 * precedence, a text-layer value is preferred to one read by OCR.
 */
function typedBeatsOcr(candidate, held) {
  return candidate?.text_source !== "ocr" && held?.text_source === "ocr";
}

function selectFact(rows, ids) {
  const wanted = new Set(ids);
  let selected = { fact: null, row: null };
  let selectedRank = null;
  for (const row of rows) {
    const rank = precedenceRank(row);
    const fact = firstWantedFact(row, wanted);
    if (!fact) continue;
    if (selectedRank == null || rank > selectedRank || (rank === selectedRank && typedBeatsOcr(fact, selected.fact))) {
      selected = { fact, row };
      selectedRank = rank;
    }
  }
  return selected;
}

function firstEventOfType(row, type) {
  for (const event of row?.events || []) {
    if (event?.type === type && event.local) return event;
  }
  return null;
}

/** Two `local` values name different dates. A day with no stated time covers every time on that day. */
function isAnotherDate(left, right) {
  if (left.slice(0, 10) !== right.slice(0, 10)) return true;
  return left.length > 10 && right.length > 10 && left !== right;
}

function selectEvent(rows, type) {
  const matches = [];
  for (const row of rows) {
    const event = firstEventOfType(row, type);
    if (!event) continue;
    matches.push({ event, row, rank: precedenceRank(row) });
  }
  if (!matches.length) return { current: null, superseded: [] };
  let currentIndex = 0;
  for (let index = 1; index < matches.length; index += 1) {
    const best = matches[currentIndex];
    if (matches[index].rank > best.rank
      || (matches[index].rank === best.rank && typedBeatsOcr(matches[index].event, best.event))) currentIndex = index;
  }
  const current = matches[currentIndex];
  const superseded = matches
    .filter((item, index) => index !== currentIndex && isAnotherDate(item.event.local, current.event.local))
    .map((item) => ({
      type,
      local: item.event.local,
      source_ref: itemSourceRef(item.row, item.event),
    }))
    .filter((item) => item.source_ref);
  return { current, superseded };
}

function isAddendumRow(row) {
  return /\baddendum\b/i.test(String(row?.label || ""));
}

function isPostponementRow(row) {
  return /\bpostponement\b/i.test(String(row?.label || ""));
}

function applyPacketEstimate(row, rank, state) {
  for (const fact of row?.facts || []) {
    if (fact?.id !== "explicit-cost-estimate") continue;
    const minUsd = fact.value?.min_usd;
    const maxUsd = fact.value?.max_usd;
    const page = fact.pdf_page;
    const sourceRef = typeof fact.source_ref === "string" ? fact.source_ref : "";
    if (!(typeof minUsd === "number" && minUsd > 0 && typeof maxUsd === "number" && maxUsd >= minUsd)) continue;
    if (!Number.isSafeInteger(page) || page < 1 || !sourceRef) continue;
    const period = fact.value?.period === "per_year" ? "per_year" : null;
    const next = { min_usd: minUsd, max_usd: maxUsd, ...(period ? { period } : {}), page, source_ref: sourceRef };
    const fromOcr = fact.text_source === "ocr";
    if (state.rank == null || rank > state.rank || (rank === state.rank && state.fromOcr && !fromOcr)) {
      state.estimate = next;
      state.rank = rank;
      state.fromOcr = fromOcr;
      state.conflict = false;
    } else if (rank === state.rank && state.fromOcr === fromOcr) {
      state.conflict = true;
    }
  }
}

/**
 * Compact, fixed-shape per-subject digest embedded in procurement_documents.json
 * so Discover, Fit, Alerts, and Prepare can render key document-derived signals
 * on initial load with zero extra fetches or lag. Current values follow
 * postponement, then addendum, then the original booklet.
 */
export function buildSubjectDigest(shard) {
  const rows = Array.isArray(shard?.rows) ? shard.rows : [];
  const allFacts = rows.flatMap((row) => row?.facts || []);
  const allEvents = rows.flatMap((row) => row?.events || []);
  const sectionsCount = rows.reduce((sum, row) => sum + (Array.isArray(row?.sections) ? row.sections.length : 0), 0);
  const pagesRead = rows.reduce((sum, row) => sum + pagesInRow(row), 0);
  const sheetsRead = rows.reduce((sum, row) => sum + (row?.page_unit === "sheets" ? row.page_count : 0), 0);
  const addendaCount = rows.filter(isAddendumRow).length;
  const hasPostponement = rows.some(isPostponementRow);

  const factPick = (ids) => selectFact(rows, ids);
  const eventPick = (type) => selectEvent(rows, type);
  const pickedFact = (...ids) => factPick(ids).fact;
  const mwbeGoalPick = factPick(["mwbe-participation-goal", "mwbe-goals"]);
  const mwbeGoalFact = mwbeGoalPick.fact;
  let mwbeGoalPct = null;
  if (mwbeGoalFact && typeof mwbeGoalFact.value === "string") {
    const m = /^(\d{1,3})%/.exec(mwbeGoalFact.value.trim());
    if (m) mwbeGoalPct = Number(m[1]);
  }
  const laborFact = pickedFact("labor-law", "prevailing-wage");
  const prevailingWage = laborFact ? laborFact.applicability !== "not_applicable" : null;
  const bidBondPick = factPick(["bid-bond"]);
  const bidBondFact = bidBondPick.fact;
  const cglPick = factPick(["insurance-commercial-general-liability", "cgl-insurance"]);
  const cglFact = cglPick.fact;
  let cglPerOccurrence = null;
  if (cglFact) {
    const raw = Array.isArray(cglFact.value) ? cglFact.value.join(" ") : String(cglFact.value || "");
    const m = /\$\s*[\d,]+(?:\.\d{2})?/.exec(raw);
    if (m) cglPerOccurrence = m[0].replace(/\s+/g, "");
  }
  const ldFact = pickedFact("liquidated-damages");
  const subChannelPick = factPick(["submission-channel"]);
  const subChannelFact = subChannelPick.fact;
  const preBidPick = eventPick("pre_bid_conference");
  const siteVisitPick = eventPick("site_visit");
  const questionsPick = eventPick("questions_deadline");
  const bidOpeningPick = eventPick("bid_opening");
  const preBid = preBidPick.current?.event ?? null;
  const siteVisit = siteVisitPick.current?.event ?? null;
  const questionsDue = questionsPick.current?.event ?? null;
  const bidOpening = bidOpeningPick.current?.event ?? null;
  const supersededEvents = [
    ...preBidPick.superseded,
    ...siteVisitPick.superseded,
    ...questionsPick.superseded,
    ...bidOpeningPick.superseded,
  ];
  const durationFact = pickedFact("period-of-performance");
  const workSitePick = factPick(["work-site"]);
  const workSite = workSitePick.fact;
  const workBoroughs = Array.isArray(workSite?.value?.boroughs)
    ? workSite.value.boroughs.filter((name) => typeof name === "string" && name)
    : [];
  let bidBondPct = null;
  if (bidBondFact) {
    const raw = Array.isArray(bidBondFact.value) ? bidBondFact.value.join(" ") : String(bidBondFact.value || "");
    const pct = /(\d{1,3})\s*%/.exec(raw);
    if (pct) {
      const number = Number(pct[1]);
      if (number >= 0 && number <= 100) bidBondPct = number;
    }
  }
  const budget = shard?.subject?.fields?.budget;
  const estimatedValueUsd = budget?.origin === "published"
    && typeof budget.amount_usd === "number"
    && Number.isFinite(budget.amount_usd)
    && budget.amount_usd > 0
    && budget.raw
    && budget.meaning === "solicitation_budget"
    && budget.currency === "USD"
    && typeof budget.source_ref === "string"
    && budget.source_ref.length > 0
    ? budget.amount_usd
    : null;

  const packet = { estimate: null, rank: null, conflict: false };
  for (const row of rows) applyPacketEstimate(row, precedenceRank(row), packet);
  const packetEstimate = packet.conflict ? null : packet.estimate;

  return {
    rfp_id: String(shard?.subject?.rfp_id || ""),
    estimated_value_usd: estimatedValueUsd,
    estimated_value_source_ref: estimatedValueUsd != null ? budget.source_ref : null,
    packet_estimate: packetEstimate,
    documents_read: rows.length,
    pages_read: pagesRead,
    sheets_read: sheetsRead,
    facts_count: allFacts.length,
    events_count: allEvents.length,
    sections_count: sectionsCount,
    addenda_count: addendaCount,
    has_postponement: hasPostponement,
    mwbe_goal_pct: mwbeGoalPct,
    mwbe_goal_source_ref: mwbeGoalPct != null ? itemSourceRef(mwbeGoalPick.row, mwbeGoalFact) : null,
    mwbe_schedule_b: Boolean(pickedFact("mwbe-utilization-plan")),
    mwbe_point_pref: Boolean(pickedFact("mwbe-technical-point-preference")),
    prevailing_wage: prevailingWage,
    bid_bond: bidBondFact ? bidBondFact.applicability : null,
    bid_bond_pct: bidBondPct,
    bid_bond_source_ref: bidBondFact ? itemSourceRef(bidBondPick.row, bidBondFact) : null,
    cgl_per_occurrence: cglPerOccurrence,
    cgl_source_ref: cglPerOccurrence ? itemSourceRef(cglPick.row, cglFact) : null,
    liquidated_damages: Boolean(ldFact && ldFact.applicability !== "not_applicable"),
    submission_channel: classifySubmissionChannel(subChannelFact?.value),
    submission_channel_source_ref: classifySubmissionChannel(subChannelFact?.value)
      ? itemSourceRef(subChannelPick.row, subChannelFact)
      : null,
    pre_bid_local: preBid?.local ?? null,
    pre_bid_source_ref: preBid ? itemSourceRef(preBidPick.current.row, preBid) : null,
    pre_bid_mandatory: preBid?.mode ? /\bmandatory\b/i.test(preBid.mode) : false,
    site_visit_local: siteVisit?.local ?? null,
    site_visit_source_ref: siteVisit ? itemSourceRef(siteVisitPick.current.row, siteVisit) : null,
    questions_due_local: questionsDue?.local ?? null,
    questions_due_source_ref: questionsDue ? itemSourceRef(questionsPick.current.row, questionsDue) : null,
    bid_opening_local: bidOpening?.local ?? null,
    bid_opening_source_ref: bidOpening ? itemSourceRef(bidOpeningPick.current.row, bidOpening) : null,
    superseded_events: supersededEvents,
    contract_duration: typeof durationFact?.value === "string" && durationFact.value.trim() ? durationFact.value.trim() : null,
    contract_duration_source_ref: typeof durationFact?.value === "string" && durationFact.value.trim()
      ? itemSourceRef(factPick(["period-of-performance"]).row, durationFact)
      : null,
    work_site_boroughs: workBoroughs.length ? workBoroughs : null,
    work_site_label: typeof workSite?.value?.label === "string" && workSite.value.label.trim() ? workSite.value.label.trim() : null,
    work_site_source_ref: workBoroughs.length || (typeof workSite?.value?.label === "string" && workSite.value.label.trim())
      ? itemSourceRef(workSitePick.row, workSite)
      : null,
  };
}

function summarizeShardCoverage(shard) {
  const rows = Array.isArray(shard?.rows) ? shard.rows : [];
  let pages = 0;
  let sectionedPages = 0;
  let facts = 0;
  let events = 0;
  let abstentions = 0;
  for (const row of rows) {
    const pageCount = pagesInRow(row);
    pages += pageCount;
    if (Array.isArray(row?.sections) && row.sections.length && (!Array.isArray(row?.unsectioned_pages) || row.unsectioned_pages.length === 0)) {
      sectionedPages += pageCount;
    }
    facts += Array.isArray(row?.facts) ? row.facts.length : 0;
    events += Array.isArray(row?.events) ? row.events.length : 0;
    abstentions += Array.isArray(row?.abstentions) ? row.abstentions.length : 0;
  }
  return { documents: rows.length, pages, contract_book_pages_sectioned: sectionedPages, facts, events, abstentions };
}

/**
 * Merge preserved existing shards (keeping order and optional section-text dirs)
 * with newly observed open RFx shards, then stage the complete publication tree.
 */
function hexDigest(value) {
  return String(value || "").replace(/^sha256:/i, "").toLowerCase();
}

function carryPriorWork(existingWork, preservedIds, mergedShards, freshIndex, retainedDocumentKeys = new Set()) {
  if (!existingWork?.index) return { entries: [], abstentions: [] };
  const preserved = new Set(preservedIds.map(String));
  const retained = retainedDocumentKeys instanceof Set ? retainedDocumentKeys : new Set(retainedDocumentKeys || []);
  const taken = new Set();
  for (const record of freshIndex.entries || []) {
    taken.add(`${record.rfp_id}:${record.document_id}:${record.section_id}`);
  }
  for (const record of freshIndex.abstentions || []) {
    const retainedDoc = retained.has(`${record.rfp_id}:${record.document_id}`);
    if (retainedDoc && record.reason === "missing_bytes") continue;
    taken.add(`${record.rfp_id}:${record.document_id}:${record.section_id}`);
  }
  const byRfp = new Map(mergedShards.map((item) => [String(item.entry.rfp_id), item.shard]));
  const entries = [];
  const abstentions = [];
  const allowed = (rfpId, documentId) => preserved.has(String(rfpId)) || retained.has(`${rfpId}:${documentId}`);
  for (const entry of existingWork.index.entries || []) {
    const key = `${entry.rfp_id}:${entry.document_id}:${entry.section_id}`;
    if (!allowed(entry.rfp_id, entry.document_id) || taken.has(key)) continue;
    const row = byRfp.get(String(entry.rfp_id))?.rows?.find((candidate) => String(candidate.document_id) === String(entry.document_id));
    const section = row?.sections?.find((candidate) => candidate.id === entry.section_id);
    if (!row || !section) continue;
    if (hexDigest(row.sha256) !== hexDigest(entry.document_sha256)) continue;
    if (section.pdf_pages?.[0] !== entry.pdf_pages?.[0] || section.pdf_pages?.[1] !== entry.pdf_pages?.[1]) continue;
    entries.push(entry);
  }
  for (const item of existingWork.index.abstentions || []) {
    const key = `${item.rfp_id}:${item.document_id}:${item.section_id}`;
    if (!allowed(item.rfp_id, item.document_id) || taken.has(key)) continue;
    const row = byRfp.get(String(item.rfp_id))?.rows?.find((candidate) => String(candidate.document_id) === String(item.document_id));
    if (!row || !(row.sections || []).some((section) => section.id === item.section_id)) continue;
    abstentions.push(item);
  }
  return { entries, abstentions };
}

function observedShardReplacesPrior(shard) {
  if (!Array.isArray(shard?.rows)) return false;
  if (shard.rows.length > 0) return true;
  return Number(shard.observation?.verified_fetches) > 0;
}

const TRANSPORT_FAILURE_TYPES = new Set(["http_error", "empty_response", "html_response", "access_required"]);

/** The source answered that the file is not there; waiting will not bring it back. */
function sourceSaysGone(failure) {
  return failure?.type === "http_error" && [401, 403, 404, 410].includes(failure.status);
}

/**
 * Why a new shard must not replace the published one: a document it lost only
 * because the download failed, or the same file read with more unread pages.
 */
function priorShardKeptReason(prior, shard) {
  const priorRows = Array.isArray(prior?.rows) ? prior.rows : [];
  const nextById = new Map((shard?.rows || []).map((row) => [String(row.document_id), row]));
  const notFetched = new Set((shard?.failures || [])
    .filter((item) => TRANSPORT_FAILURE_TYPES.has(item?.type) && !sourceSaysGone(item))
    .map((item) => String(item.document_id)));
  if (priorRows.some((row) => !nextById.has(String(row.document_id)) && notFetched.has(String(row.document_id)))) {
    return "fetch_failure";
  }
  const lostOcr = priorRows.some((row) => {
    const next = nextById.get(String(row.document_id));
    return next
      && hexDigest(next.sha256) === hexDigest(row.sha256)
      && next.extraction_key?.extractor === row.extraction_key?.extractor
      && (next.ocr_required_pages?.length ?? 0) > (row.ocr_required_pages?.length ?? 0);
  });
  return lostOcr ? "ocr_regression" : null;
}

function unchangedVerifiedShard(existingItem, replacement, retainedIds) {
  const prior = existingItem?.shard;
  const priorRows = Array.isArray(prior?.rows) ? prior.rows : [];
  const nextRows = Array.isArray(replacement?.rows) ? replacement.rows : [];
  if (!priorRows.length || priorRows.length !== nextRows.length || retainedIds.size !== priorRows.length) return false;
  const priorText = Buffer.isBuffer(existingItem.bytes) ? existingItem.bytes.toString("utf8") : "";
  if (priorText.includes("/Users/") || priorText.includes("/home/") || priorText.includes("file:")) return false;
  const fields = [
    "rfp_id", "bpm_id", "epin", "round_label", "displayed_id", "request_id",
    "source_publisher", "title", "agency", "navigator_url", "official_notice_url",
  ];
  for (const field of fields) {
    const left = prior.subject?.[field] ?? null;
    const right = replacement.subject?.[field] ?? null;
    if (left == null && right == null) continue;
    if (String(left ?? "") !== String(right ?? "")) return false;
  }
  if (JSON.stringify(prior.subject?.fields?.budget ?? null) !== JSON.stringify(replacement.subject?.fields?.budget ?? null)) {
    return false;
  }
  for (let index = 0; index < priorRows.length; index += 1) {
    const priorRow = priorRows[index];
    const nextRow = nextRows[index];
    if (String(priorRow?.document_id) !== String(nextRow?.document_id)) return false;
    if (!retainedIds.has(String(priorRow.document_id))) return false;
    if (!/^[a-f0-9]{64}$/.test(String(priorRow.sha256 || ""))) return false;
    if (hexDigest(priorRow.sha256) !== hexDigest(nextRow?.sha256)) return false;
  }
  return true;
}

function recheckShardModelReadings(shard) {
  const rows = shard.rows.map(recheckPublishedTier2Row);
  return rows.some((row, i) => row !== shard.rows[i]) ? { ...shard, rows } : shard;
}

export function stageMergedProcurementPublication({
  existingSiteDataDir = null,
  observedShards = new Map(),
  observedSubjects = new Map(),
  publicationDir,
  generatedAt = new Date().toISOString(),
  ontologyVersion = DEFAULT_ONTOLOGY_VERSION,
  cost = null,
  workIndex = null,
  retainedDocuments = [],
  workIndexRetainedKeys = new Set(),
} = {}) {
  const retainedDocumentKeys = new Set((retainedDocuments || []).map((item) => `${item.rfp_id}:${item.document_id}`));
  const retainedWorkKeys = workIndexRetainedKeys instanceof Set
    ? workIndexRetainedKeys
    : new Set(workIndexRetainedKeys || []);
  const workDocumentKeys = new Set([...retainedDocumentKeys, ...retainedWorkKeys]);
  const retainedIdsFor = (rfpId) => new Set(
    (retainedDocuments || []).filter((item) => String(item.rfp_id) === String(rfpId)).map((item) => String(item.document_id)),
  );
  const existing = existingSiteDataDir && existsSync(path.join(existingSiteDataDir, "procurement_documents.json"))
    ? readProcurementDocumentPublication(existingSiteDataDir)
    : null;

  rmSync(publicationDir, { recursive: true, force: true });
  const shardDir = path.join(publicationDir, "procurement_documents");
  mkdirSync(shardDir, { recursive: true });

  const mergedShards = [];
  const mergedRfpIds = new Set();
  const preservedIds = [];
  const priorWorkShardIds = [];
  const updatedIds = [];

  if (existing) {
    for (const item of existing.shards) {
      const rfpId = String(item.entry.rfp_id);
      const relPath = shardPathForId(rfpId);
      if (!relPath) continue;
      mergedRfpIds.add(rfpId);
      const observed = observedShards.get(rfpId);
      const replacement = observed && recheckShardModelReadings(observed);
      if (replacement && !item.sectionText && !unchangedVerifiedShard(item, replacement, retainedIdsFor(rfpId))) {
        const bytes = Buffer.from(stableJson(replacement));
        const dest = path.join(publicationDir, ...relPath.split("/"));
        writeFileSync(dest, bytes);
        mergedShards.push({
          entry: {
            path: relPath,
            bytes: bytes.length,
            sha256: sha256Hex(bytes),
            row_count: replacement.rows.length,
            rfp_id: rfpId,
          },
          shard: replacement,
        });
        updatedIds.push(rfpId);
      } else {
        // Keep the reviewed shard and companion sections, refreshing any stale model readings.
        const shard = recheckShardModelReadings(item.shard);
        const bytes = shard === item.shard ? item.bytes : Buffer.from(stableJson(shard));
        const dest = path.join(publicationDir, ...relPath.split("/"));
        writeFileSync(dest, bytes);
        if (item.sectionText) {
          const srcSectionDir = path.join(path.dirname(item.sourcePath), `rfx-${rfpId}`);
          const dstSectionDir = path.join(shardDir, `rfx-${rfpId}`);
          if (existsSync(srcSectionDir)) cpSync(srcSectionDir, dstSectionDir, { recursive: true });
        }
        const entry = bytes === item.bytes
          ? item.entry
          : { ...item.entry, bytes: bytes.length, sha256: sha256Hex(bytes) };
        mergedShards.push({ entry, shard });
        // Keep the prior work index for this shard even if its facts changed.
        priorWorkShardIds.push(rfpId);
        if (bytes === item.bytes) preservedIds.push(rfpId);
        else updatedIds.push(rfpId);
      }
    }
  }

  const addedIds = [];
  const newRfpIds = [...observedShards.keys()]
    .map(String)
    .filter((rfpId) => !mergedRfpIds.has(rfpId))
    .sort((a, b) => {
      const aNum = /^\d+$/.test(a);
      const bNum = /^\d+$/.test(b);
      if (aNum && bNum) return Number(a) - Number(b);
      if (aNum !== bNum) return aNum ? -1 : 1;
      return a.localeCompare(b);
    });

  for (const rfpId of newRfpIds) {
    const observed = observedShards.get(rfpId);
    const relPath = shardPathForId(rfpId);
    if (!relPath || !Array.isArray(observed?.rows) || observed.rows.length === 0) continue;
    const shard = recheckShardModelReadings(observed);
    const bytes = Buffer.from(stableJson(shard));
    writeFileSync(path.join(publicationDir, ...relPath.split("/")), bytes);
    mergedShards.push({
      entry: {
        path: relPath,
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
        row_count: shard.rows.length,
        rfp_id: rfpId,
      },
      shard,
    });
    mergedRfpIds.add(rfpId);
    addedIds.push(rfpId);
  }

  const bindingForMergedShard = (noticeId, binding) => {
    if (!binding || typeof binding !== "object") return null;
    const direct = String(binding.rfp_id || "");
    if (direct && mergedRfpIds.has(direct)) return binding;
    const requestId = /^notice:(\d{11})$/.exec(String(noticeId || ""))?.[1] || "";
    const cityId = requestId ? `cr-${requestId}` : "";
    if (cityId && mergedRfpIds.has(cityId)) return { ...binding, rfp_id: cityId };
    return null;
  };

  const subjects = {};
  if (existing?.manifest?.subjects && typeof existing.manifest.subjects === "object") {
    for (const [noticeId, binding] of Object.entries(existing.manifest.subjects)) {
      const kept = bindingForMergedShard(noticeId, binding);
      if (kept) subjects[noticeId] = kept;
    }
  }
  for (const [noticeId, binding] of [...observedSubjects.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const kept = bindingForMergedShard(noticeId, binding);
    if (kept) subjects[noticeId] = kept;
  }

  const coverage = {
    documents: 0,
    pages: 0,
    contract_book_pages_sectioned: 0,
    facts: 0,
    events: 0,
    abstentions: 0,
  };
  for (const item of mergedShards) {
    const part = summarizeShardCoverage(item.shard);
    coverage.documents += part.documents;
    coverage.pages += part.pages;
    coverage.contract_book_pages_sectioned += part.contract_book_pages_sectioned;
    coverage.facts += part.facts;
    coverage.events += part.events;
    coverage.abstentions += part.abstentions;
  }

  const shardByRfpId = new Map(mergedShards.map((item) => [String(item.entry.rfp_id), item.shard]));
  const subjectDigests = {};
  for (const [noticeId, binding] of Object.entries(subjects).sort(([a], [b]) => a.localeCompare(b))) {
    const shard = shardByRfpId.get(String(binding?.rfp_id || ""));
    if (shard) subjectDigests[noticeId] = buildSubjectDigest(shard);
  }

  let publishedWork = null;
  if (workIndex) {
    const freshAbstentions = (workIndex.index.abstentions || []).filter((item) => {
      const retainedDoc = workDocumentKeys.has(`${item.rfp_id}:${item.document_id}`);
      return !(retainedDoc && item.reason === "missing_bytes");
    });
    const carried = carryPriorWork(existing?.workIndex, priorWorkShardIds, mergedShards, workIndex.index, workDocumentKeys);
    const workChanged = carried.entries.length || carried.abstentions.length
      || freshAbstentions.length !== (workIndex.index.abstentions || []).length;
    publishedWork = workChanged
      ? composeProcurementWorkIndex({
        generatedAt,
        entries: [...carried.entries, ...workIndex.index.entries],
        abstentions: [...carried.abstentions, ...freshAbstentions],
        fetchFailed: workIndex.coverage.fetch_failed,
      })
      : workIndex;
    if (publishedWork.sha256 !== sha256Hex(publishedWork.bytes)) {
      throw new Error("work index sha256 does not match its bytes");
    }
    const workPath = path.join(publicationDir, ...WORK_INDEX_RELATIVE_PATH.split("/"));
    writeFileSync(workPath, publishedWork.bytes);
    coverage.work = publishedWork.coverage;
  }

  const manifest = {
    schema: NAVIGATOR_MANIFEST_SCHEMA,
    version: existing?.manifest?.version ?? 1,
    generated_at: generatedAt,
    representation: "sharded",
    shard_schema: NAVIGATOR_DOCUMENT_SCHEMA,
    ontology_version: existing?.manifest?.ontology_version ?? ontologyVersion,
    shards: mergedShards.map((item) => item.entry),
    subjects,
    subject_digests: subjectDigests,
    coverage,
    ...(publishedWork ? {
      work_index: {
        schema: WORK_INDEX_SCHEMA,
        version: WORK_INDEX_VERSION,
        path: WORK_INDEX_RELATIVE_PATH,
        bytes: publishedWork.bytes.length,
        sha256: publishedWork.sha256,
      },
    } : {}),
    cost: cost || existing?.manifest?.cost || { model_calls: 0, ocr_pages: 0 },
  };
  writeFileSync(path.join(publicationDir, "procurement_documents.json"), stableJson(manifest));

  return Object.freeze({
    manifest,
    preserved_rfp_ids: Object.freeze(preservedIds),
    updated_rfp_ids: Object.freeze(updatedIds),
    added_rfp_ids: Object.freeze(addedIds),
    total_shards: mergedShards.length,
    total_subjects: Object.keys(subjects).length,
  });
}

async function loadRfxRows({ rfxDumpPath, fetchImpl }) {
  if (rfxDumpPath) return parseRfxDump(readFileSync(rfxDumpPath, "utf8"));
  const response = await fetchImpl(RFX_DATA_URL, { headers: PASSPORT_FETCH_HEADERS });
  if (!response.ok) throw new Error(`RFx dump acquisition failed: HTTP ${response.status}`);
  return parseRfxDump(await response.text());
}

/**
 * End-to-end bounded refresh of open solicitation documents.
 * Skips individual failing RFx observations rather than discarding valid shards.
 */
export async function refreshOpenProcurementDocuments({
  listingsPath = DEFAULT_LISTINGS,
  siteDataDir = DEFAULT_SITE_DATA_DIR,
  previousSiteDataDir = siteDataDir,
  stagingDir = defaultStagingDir(),
  summaryOut = DEFAULT_SUMMARY_OUT,
  rfxDumpPath = null,
  maxTargets = DEFAULT_MAX_TARGETS,
  pauseMs = DEFAULT_PAUSE_MS,
  maxDocumentBytes = DEFAULT_OFFLINE_MAX_DOCUMENT_BYTES,
  enableOcr = false,
  ocrMaxPages = DEFAULT_OCR_MAX_NEW_PAGES_PER_DOCUMENT,
  ocrRunSeconds = DEFAULT_OCR_RUN_SECONDS,
  ocrNowMs = () => performance.now(),
  rereadFetchSeconds = DEFAULT_REREAD_FETCH_SECONDS,
  // Where fetched files are stored. A replay points this away from the checkout.
  projectRoot = ROOT,
  tier2OllamaUrl = null,
  tier2Model = DEFAULT_TIER2_MODEL,
  tier2MaxExistingFacts = 4,
  tier2LeadsOut = null,
  fetchImpl = globalThis.fetch,
  httpGet = null,
  nowIso = () => new Date().toISOString(),
} = {}) {
  reconcileCorpusHandoff({ root: ROOT });
  if (tier2OllamaUrl && !tier2LeadsOut) {
    throw new Error("--tier2-ollama-url requires --tier2-leads-out <file>. The model pass only writes review leads and does not change published bid-document rows.");
  }
  const externalReader = await documentReaderStatus();
  if (enableOcr && !externalReader.ocr) {
    throw new Error(`OCR was asked for, but document reader ${externalReader.name} ${externalReader.version} cannot run it now`);
  }
  const listingsArtifact = JSON.parse(readFileSync(listingsPath, "utf8"));
  const { rfpIds, cityRecordTargets, subjectsByNoticeId } = selectCorroboratedOpenTargets(listingsArtifact, { maxTargets });

  const resolvedStaging = path.resolve(stagingDir);
  const extractionDir = path.join(resolvedStaging, "extractions");
  const readingDir = path.join(resolvedStaging, "readings");
  // Reads that left scanned pages unread, one per file hash. Only a rules change reads them back.
  const unfinishedDir = path.join(resolvedStaging, "extractions-unfinished");
  const tier2CacheDir = path.join(resolvedStaging, "tier2");
  const publicationDir = path.join(resolvedStaging, "publication");
  mkdirSync(extractionDir, { recursive: true });
  mkdirSync(readingDir, { recursive: true });

  let cacheFilesDiscarded = 0;
  const countDiscardedCacheFile = () => { cacheFilesDiscarded += 1; };
  // Document reads stay on disk: the cache is larger than this process's heap.
  sweepDeadSpillDirs(resolvedStaging);
  const extractionCache = createExtractionDiskCache({
    extractionDir,
    unfinishedDir,
    spillDir: path.join(resolvedStaging, `${SPILL_PREFIX}${process.pid}`),
    serialize: stableJson,
    onDiscard: countDiscardedCacheFile,
  });
  const state = createNavigatorObservationState(
    [],
    readCachedJsonFiles(readingDir, countDiscardedCacheFile),
    [],
    { cache: extractionCache },
  );
  const priorPublication = previousSiteDataDir && existsSync(path.join(previousSiteDataDir, "procurement_documents.json"))
    ? readProcurementDocumentPublication(previousSiteDataDir)
    : null;
  const priorShards = new Map((priorPublication?.shards || []).map((item) => [String(item.entry.rfp_id), item.shard]));

  const observedShards = new Map();
  const failures = [];
  const retained = [];
  const workIndexRetainedKeys = new Set();
  const shardsKept = { fetch_failure: 0, ocr_regression: 0 };
  let documentsVerified = 0;
  const admitObservedShard = (shardId, shard) => {
    documentsVerified += Number(shard.observation?.verified_fetches) || 0;
    const keptReason = priorShardKeptReason(priorShards.get(String(shardId)), shard);
    if (keptReason) shardsKept[keptReason] += 1;
    else if (observedShardReplacesPrior(shard)) observedShards.set(String(shardId), shard);
  };
  const totalTargets = rfpIds.length + cityRecordTargets.length;
  let ocrPagesRun = 0;
  let tier2ModelCalls = 0;
  let tier2LeadsAccepted = 0;
  let tier2LeadsWritten = 0;

  const extractorVersion = externalReader.text_layer;
  let ocrPagesFailed = 0;
  let ocrPagesDeferred = 0;
  let ocrPagesGivenUp = 0;
  let ocrDocumentsPending = 0;
  let ocrElapsedMs = 0;
  // The reader runs OCR itself. The whole of a read that ran any counts against the allowance.
  let readStartedMs = null;
  const ocrSpentMs = () => ocrElapsedMs + (readStartedMs === null ? 0 : ocrNowMs() - readStartedMs);
  const readForRefresh = async (request) => {
    readStartedMs = ocrNowMs();
    let reading = null;
    try {
      reading = await readDocument(request);
      return reading;
    } finally {
      if (reading?.cache.ocr_pages_run > 0) ocrElapsedMs += ocrNowMs() - readStartedMs;
      readStartedMs = null;
    }
  };
  const resolvedPdfLibraryVersion = externalReader.text_layer;
  const ocr = enableOcr ? {
    mode: "flagged",
    maxNewPages: ocrMaxPages,
    shouldContinue: () => ocrSpentMs() < ocrRunSeconds * 1000,
    skipLowSignalLabels: true,
  } : { mode: "off" };
  // The staging directory is the reader's cache, so OCR text from earlier runs is reused.
  const readStoredBytes = async (bytes, meta) => {
    const request = { bytes, label: meta.label, cacheDir: resolvedStaging, ocr };
    const reading = await readForRefresh(request);
    ocrPagesRun += reading.cache.ocr_pages_run;
    ocrPagesFailed += reading.counts.pages_ocr_failed;
    ocrPagesDeferred += reading.counts.pages_ocr_pending;
    ocrPagesGivenUp += reading.ocr_given_up_pages.length;
    cacheFilesDiscarded += reading.cache.files_discarded;
    if (reading.ocr_pending_pages.length) ocrDocumentsPending += 1;
    notePublisherReading(reading, {
      ...(meta.handoff || {}),
      mode: ocr.mode,
      cache_hit: (reading.cache?.ocr_pages_reused || 0) > 0,
    });
    return readingToExtraction(reading);
  };
  const getter = httpGet || ((url, request) => boundedHttpGet(url, {
    fetchImpl: (target, init) => fetchImpl(target, {
      ...init,
      headers: request.kind === "city_record_document"
        ? { "user-agent": "cityscroll-civic-observer/1.0" }
        : PASSPORT_FETCH_HEADERS,
    }),
    maxBytes: request.maxBytes,
    allowedUrl: request.kind === "navigator"
      ? isAllowedNavigatorUrl
      : request.kind === "city_record_document"
        ? isAllowedCityRecordDocumentUrl
        : isAllowedNavigatorDocumentUrl,
  }));

  if (totalTargets > 0) {
    if (resolvedPdfLibraryVersion === "unavailable") {
      throw new Error("the PDF text library is unavailable; no solicitation document can be read");
    }

    if (rfpIds.length > 0) {
      const rfxRows = await loadRfxRows({ rfxDumpPath, fetchImpl });
      for (let offset = 0; offset < rfpIds.length; offset += MAX_TARGET_RFX_IDS) {
        const batch = rfpIds.slice(offset, offset + MAX_TARGET_RFX_IDS);
        process.stderr.write(`observe passport batch ${offset + 1}-${offset + batch.length}/${rfpIds.length}: ${batch.join(",")}\n`);
        const batchResult = await observeNavigatorRfxDocuments({
          targetRfpIds: batch,
          rfxRows,
          httpGet: getter,
          extractor: readStoredBytes,
          projectRoot,
          state,
          extractorVersion,
          pdfLibraryVersion: resolvedPdfLibraryVersion,
          ontologyVersion: DEFAULT_ONTOLOGY_VERSION,
          rulesVersion: DEFAULT_RULES_VERSION,
          maxDocumentBytes,
          priorShards,
        });
        for (const [rfpId, shard] of batchResult.shards) admitObservedShard(rfpId, shard);
        for (const item of batchResult.retained || []) retained.push(item);
        for (const item of batchResult.failures) failures.push(item);
        if (offset + MAX_TARGET_RFX_IDS < rfpIds.length) await sleep(pauseMs);
      }
    }

    if (cityRecordTargets.length > 0) {
      for (let index = 0; index < cityRecordTargets.length; index += 1) {
        const target = cityRecordTargets[index];
        const crResult = await observeCityRecordNoticeDocuments({
          targets: [target],
          httpGet: getter,
          extractor: readStoredBytes,
          projectRoot,
          state,
          extractorVersion,
          pdfLibraryVersion: resolvedPdfLibraryVersion,
          ontologyVersion: DEFAULT_ONTOLOGY_VERSION,
          rulesVersion: DEFAULT_RULES_VERSION,
          maxDocumentBytes,
          priorShards,
        });
        for (const [shardId, shard] of crResult.shards) admitObservedShard(shardId, shard);
        for (const item of crResult.retained || []) retained.push(item);
        for (const item of crResult.failures) failures.push(item);
        if (index + 1 < cityRecordTargets.length) await sleep(Math.min(pauseMs, 250));
      }
    }

    const tier2LeadDocuments = [];
    const tier2RejectionReasons = {};
    if (tier2OllamaUrl && observedShards.size > 0) {
      const noticeIdByShard = new Map();
      for (const [noticeId, subject] of subjectsByNoticeId) {
        noticeIdByShard.set(String(subject.rfp_id), noticeId);
      }
      // The last read of the file that has pages, as the in-memory Map order gave it.
      const pagesFor = (sha256) => state.extractions.forSha(sha256)
        .filter((extraction) => Array.isArray(extraction.pages)).at(-1)?.pages;
      for (const [shardId, shard] of observedShards.entries()) {
        const shardFactsCount = (shard.rows || []).reduce((acc, r) => acc + (r.facts || []).length, 0);
        if (shardFactsCount > tier2MaxExistingFacts) continue;
        for (const row of shard.rows || []) {
          // Cells are not prose, so the model never sees a spreadsheet.
          const pages = row.file_kind === "spreadsheet" ? null : pagesFor(row.sha256);
          if (!pages || (row.facts || []).length >= 4) continue;
          const t2 = await extractTier2VerifiedFromPages({
            sha256: row.sha256,
            label: row.label,
            pages,
            existingFacts: row.facts || [],
            existingEvents: row.events || [],
            existingAbstentions: row.abstentions || [],
            ollamaUrl: tier2OllamaUrl,
            model: tier2Model,
            cacheDir: tier2CacheDir,
            fetchImpl,
          });
          tier2ModelCalls += t2.modelCalls;
          const candidates = t2.leads || [];
          tier2LeadsWritten += candidates.length;
          for (const lead of candidates) {
            if (lead.outcome === "accepted") tier2LeadsAccepted += 1;
            else tier2RejectionReasons[lead.outcome] = (tier2RejectionReasons[lead.outcome] || 0) + 1;
          }
          tier2LeadDocuments.push({
            notice_id: noticeIdByShard.get(String(shardId)) || null,
            label: row.label || null,
            sha256: row.sha256 || null,
            candidates,
          });
        }
      }
    }
    if (tier2OllamaUrl) {
      mkdirSync(path.dirname(path.resolve(tier2LeadsOut)), { recursive: true });
      writeFileSync(path.resolve(tier2LeadsOut), stableJson({
        schema: "cityscroll.tier2_document_leads.v1",
        documents: tier2LeadDocuments,
        summary: {
          documents_read: tier2LeadDocuments.length,
          model_calls: tier2ModelCalls,
          candidates: tier2LeadsWritten,
          accepted: tier2LeadsAccepted,
          rejection_reasons: tier2RejectionReasons,
        },
      }));
    }

  }

  // A shard whose notice was not observed in this run (it left the open list, or its
  // download failed) is otherwise published again exactly as it was last read. Read
  // its rows again when the rules have changed or OCR is unfinished.
  const observedShardCount = observedShards.size;
  const rereadRows = [];
  const rereadLeft = [];
  const rereadStartedMs = performance.now();
  const mayFetchForReread = () => resolvedPdfLibraryVersion !== "unavailable"
    && performance.now() - rereadStartedMs < rereadFetchSeconds * 1000;
  // Failed fetches for a re-read, counted per row under these rules and this reader. A file that was
  // replaced at its address, or that cannot be read, is not downloaded again run after run.
  const rereadTriesPath = path.join(resolvedStaging, "reread-tries.json");
  const triesSuffix = `|${DEFAULT_RULES_VERSION}|${externalReader.name}|${externalReader.version}|`;
  const triesKey = (item) => `${item.rfp_id}|${item.document_id}|${item.sha256}|${item.reason}${triesSuffix}${item.extractor}`;
  const storedTries = existsSync(rereadTriesPath) ? readCacheFile(rereadTriesPath, { onDiscard: countDiscardedCacheFile }) : null;
  const rereadTries = Object.fromEntries(Object.entries(storedTries || {}).filter(([key]) => key.includes(triesSuffix)));
  // One request at a time, with the same pause the observers leave between requests.
  let rereadFetches = 0;
  const pausedGetter = async (url, request) => {
    if (rereadFetches++ > 0) await sleep(pauseMs);
    return getter(url, request);
  };
  for (const [shardId, priorShard] of priorShards) {
    if (observedShards.has(shardId)) continue;
    const result = await rereadPublishedShard({
      shard: priorShard,
      state,
      httpGet: pausedGetter,
      projectRoot,
      extractor: readStoredBytes,
      extractorVersion,
      pdfLibraryVersion: resolvedPdfLibraryVersion,
      ontologyVersion: DEFAULT_ONTOLOGY_VERSION,
      rulesVersion: DEFAULT_RULES_VERSION,
      maxDocumentBytes,
      mayFetch: mayFetchForReread,
      mayRunOcr: () => enableOcr && ocr.shouldContinue(),
      failedTries: (item) => rereadTries[triesKey(item)] || 0,
    });
    rereadLeft.push(...result.left);
    if (!result.reread.length) continue;
    rereadRows.push(...result.reread);
    observedShards.set(shardId, result.shard);
    // Every row of the replaced shard that was not read again keeps its place in the work index.
    const rfpId = String(result.shard.subject?.rfp_id ?? shardId);
    const rereadKeys = new Set(result.reread.map((item) => `${item.rfp_id}:${item.document_id}`));
    for (const row of result.shard.rows) {
      if (rereadKeys.has(`${rfpId}:${row.document_id}`)) continue;
      workIndexRetainedKeys.add(`${rfpId}:${row.document_id}`);
    }
  }

  const triesBefore = JSON.stringify(rereadTries);
  for (const item of rereadLeft) {
    if (item.tried) rereadTries[triesKey(item)] = (rereadTries[triesKey(item)] || 0) + 1;
  }
  for (const item of rereadRows) delete rereadTries[triesKey(item)];
  if (JSON.stringify(rereadTries) !== triesBefore || (storedTries && Object.keys(storedTries).length !== Object.keys(rereadTries).length)) {
    writeCacheFile(rereadTriesPath, stableJson(rereadTries));
  }

  if (totalTargets > 0 || rereadRows.length > 0 || state.extraction_runs > 0) {
    // Reads made in this run move into the cache; the ones found there were not changed.
    extractionCache.commit();
    for (const reading of state.fact_projections.values()) {
      const keyDigest = sha256Hex(reading.cache_key);
      writeCacheFile(path.join(readingDir, `${keyDigest}.json`), stableJson(reading));
    }
  }
  extractionCache.dispose();
  // Publishing now would only stamp the old readings with a new date.
  if (totalTargets > 0 && !documentsVerified && !retained.length && !rereadRows.length && failures.length) {
    throw new Error(`no solicitation document could be fetched: ${failures.length} failure(s) across ${totalTargets} target(s)`);
  }

  const generatedAt = nowIso();
  const retainedDocumentKeys = new Set(retained.map((item) => `${item.rfp_id}:${item.document_id}`));
  const workIndex = buildProcurementWorkIndex({
    shards: [...observedShards.values()],
    extractions: state.extractions,
    failures,
    generatedAt,
    retainedDocumentKeys: new Set([...retainedDocumentKeys, ...workIndexRetainedKeys]),
  });
  const staged = stageMergedProcurementPublication({
    existingSiteDataDir: previousSiteDataDir,
    observedShards,
    observedSubjects: subjectsByNoticeId,
    publicationDir,
    generatedAt,
    cost: { model_calls: tier2ModelCalls, ocr_pages: ocrPagesRun },
    workIndex,
    retainedDocuments: retained,
    workIndexRetainedKeys,
  });

  const published = publishProcurementDocuments({
    generatedDir: publicationDir,
    siteDataDir,
  });

  const summary = {
    schema: "cityscroll.open_procurement_documents_refresh_summary.v1",
    generated_at: published.generated_at,
    targets_selected: totalTargets,
    passport_targets_selected: rfpIds.length,
    city_record_targets_selected: cityRecordTargets.length,
    observed_shards: observedShardCount,
    preserved_shards: staged.preserved_rfp_ids.length,
    added_shards: staged.added_rfp_ids.length,
    updated_shards: staged.updated_rfp_ids.length,
    total_shards: published.shards.length,
    total_subjects: staged.total_subjects,
    coverage: staged.manifest.coverage,
    work: staged.manifest.coverage.work || null,
    extraction_cache_misses: state.extraction_runs,
    fact_cache_hits: state.fact_cache_hits ?? 0,
    fact_cache_misses: state.fact_projection_runs ?? 0,
    ocr_pages_run: ocrPagesRun,
    ocr_pages_failed: ocrPagesFailed,
    ocr_pages_deferred: ocrPagesDeferred,
    ocr_pages_given_up: ocrPagesGivenUp,
    ocr_documents_pending: ocrDocumentsPending,
    tier2_model_calls: tier2ModelCalls,
    tier2_leads_accepted: tier2LeadsAccepted,
    tier2_leads_written: tier2LeadsWritten,
    cache_files_discarded: cacheFilesDiscarded,
    document_reader: { name: externalReader.name, version: externalReader.version, source: externalReader.source },
    shards_kept_after_fetch_failure: shardsKept.fetch_failure,
    shards_kept_after_ocr_regression: shardsKept.ocr_regression,
    failure_count: failures.length,
    retained_documents: retained.length,
    rows_reread_from_cache: rereadRows.filter((item) => item.source === "cache").length,
    rows_reread_from_fetch: rereadRows.filter((item) => item.source === "fetch").length,
    rows_left_unread: rereadLeft.length,
    rows_left_unread_reasons: countBy(rereadLeft, (item) => `${item.reason}:${item.left}`),
    reread: rereadRows,
    reread_left: rereadLeft,
    retained,
    failures,
  };
  if (summaryOut) {
    mkdirSync(path.dirname(path.resolve(summaryOut)), { recursive: true });
    writeFileSync(path.resolve(summaryOut), stableJson(summary));
  }
  return summary;
}

// The warehouse refresh pins one release before observing new documents. The
// copied manifest and its reviewed section shards must survive a clean checkout
// and a channel switch during refresh.
export async function hydrateActiveProcurementDocuments({ store, channel, destination }) {
  const datasetId = "open-procurement-documents";
  const snapshot = await store.getJson(channelKeyFor(channel));
  const current = snapshot?.datasets?.[datasetId];
  if (!current?.release_id) throw new Error("no active procurement document release to preserve");
  const release = validateReleaseManifest(await store.getJson(releaseKeyFor(datasetId, current.release_id)));
  if (release.dataset_id !== datasetId || release.release_id !== current.release_id
    || sha256Hex(Buffer.from(JSON.stringify(release.files))) !== current.manifest_sha256) {
    throw new Error("procurement document release does not match the active channel");
  }
  const files = await runWithConcurrency(release.files, 4, async (entry) => {
    if (entry.served_path !== "data/procurement_documents.json"
      && !entry.served_path.startsWith("data/procurement_documents/")) {
      throw new Error(`unexpected procurement document release path: ${entry.served_path}`);
    }
    const bytes = await store.getBytes(entry.object_key);
    if (!bytes || bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
      throw new Error(`procurement document release digest mismatch: ${entry.served_path}`);
    }
    return { path: entry.served_path.slice("data/".length), bytes };
  });
  for (const file of files) {
    const target = path.join(destination, file.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, file.bytes);
  }
  readProcurementDocumentPublication(destination);
}

async function runRefresh(options) {
  // A missing reader fails before the release hydration below.
  if (options.enableOcr) await requireDocumentOcr();
  else await documentReaderStatus();
  if (options.siteDataDir !== DEFAULT_SITE_DATA_DIR || !isDatasetGitRetired("open-procurement-documents")) {
    return refreshOpenProcurementDocuments(options);
  }
  const bucketName = process.env.CITYSCROLL_R2_PUBLISH_BUCKET;
  if (!bucketName) throw new Error("the warehouse R2 store is required to preserve the active procurement document release");
  const tokenFile = process.env.CITYSCROLL_R2_TOKEN_FILE;
  const apiToken = tokenFile ? readFileSync(tokenFile, "utf8").trim() : process.env.CLOUDFLARE_API_TOKEN;
  const store = createCloudflareR2ApiStore({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID, bucketName, apiToken,
  });
  const channel = process.env.CITYSCROLL_R2_PUBLISH_CHANNEL || "production";
  assertProductionWriterAuthority({ store, channel });
  return withTempDir("procurement-documents-active-", async (previousSiteDataDir) => {
    await hydrateActiveProcurementDocuments({ store, channel, destination: previousSiteDataDir });
    return refreshOpenProcurementDocuments({ ...options, previousSiteDataDir });
  });
}

export function refreshSummaryLine(summary) {
  return `open procurement documents refresh: targets=${summary.targets_selected} `
    + `observed=${summary.observed_shards} added=${summary.added_shards} `
    + `preserved=${summary.preserved_shards} subjects=${summary.total_subjects} `
    + `documents=${summary.coverage.documents} facts=${summary.coverage.facts} `
    + `ocr_run=${summary.ocr_pages_run} ocr_failed=${summary.ocr_pages_failed} `
    + `ocr_deferred=${summary.ocr_pages_deferred} ocr_given_up=${summary.ocr_pages_given_up} `
    + `ocr_documents_pending=${summary.ocr_documents_pending} `
    + `reread_cache=${summary.rows_reread_from_cache} reread_fetch=${summary.rows_reread_from_fetch} `
    + `left_unread=${summary.rows_left_unread} `
    + `failures=${summary.failure_count}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  console.log(refreshSummaryLine(await runRefresh(options)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
