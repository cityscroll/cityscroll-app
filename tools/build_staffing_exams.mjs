#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  buildListAggregateIndex,
  joinExamToListAggregate,
} from "../worker/src/lib/civil_service_list_join.mjs";
import {
  utilizationRowsForExam,
} from "../worker/src/lib/eligible_list_utilization.mjs";
import { applyNoeFeeSalaryFromBody } from "../worker/src/lib/noe_fee_salary.mjs";
import {
  attachStaffingListForecast,
  buildScheduleListPairs,
  buildStaffingLagModel,
  buildStaffingListBacktest,
  canonicalHistoricalSchedule,
  publicStaffingModelReport,
} from "../worker/src/lib/staffing_list_prediction.mjs";
import {
  attachOasysDeepLink,
  oasysNoeUrl,
  OASY_API_ACTIVE_EXAMS,
  OASY_SOURCE_ID,
} from "./lib/oasys_exam_map.mjs";
import {
  buildOpenCompetitiveSnapshot,
  indexOasysActiveExams,
  parseDcasOpenCompetitivePage,
} from "./lib/dcas_open_competitive.mjs";
import { parseNoeFeeSalaryFromBody } from "../worker/src/lib/noe_fee_salary.mjs";
import {
  examFormatFromNoeText,
  testMethodLabel,
} from "../worker/src/lib/noe_differentiators.mjs";
import { refreshNoticeDetails } from "./build_noe_differentiators.mjs";
import { refreshOasysExamMap } from "./build_oasys_exam_map.mjs";
import {
  applyNoeDifferentiatorRecord,
  stampExamDifferentiatorFacets,
} from "../worker/src/lib/noe_differentiators.mjs";
import {
  listAggregateBelongsToExamCycle,
  measureExamTemporalIncoherence,
  outcomeBelongsToExamCycle,
} from "../site/exam_process_spine.mjs";
import {
  buildInterestTaxonomyIndex,
  classifyInterest as classifyInterestFromTaxonomy,
  compileTitleRules,
  interestAreaIds,
  validateInterestTaxonomy,
} from "../site/exam_interest_taxonomy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = path.join(ROOT, "site", "data", "exam_sources");
const OUTPUT = path.join(ROOT, "site", "data", "staffing_exams.json");
const DENSIFY_RECEIPT_DIR = path.join(SOURCE_DIR, "verification_receipts");
const ANNUAL_ID = "4ptz-hmtc";
const OUTCOMES_ID = "dcas-annual-exam-outcomes";
const ACTIVE_LIST_ID = "vx8i-nprf";
const CITY_RECORD_ID = "dg92-zbpx";
const CURRENT_ID = "dcas-open-competitive";
const CURRENT_PAGE_URL =
  "https://www.nyc.gov/site/dcas/employment/exam-schedules-open-competitive-exams.page";
const CURRENT_FILE = "dcas_open_competitive.json";
const NOE_ID = "dcas-noe";
const NOE_DENSIFY_ID = "dcas-noe-fee-salary-densify";
const NOE_DIFF_ID = "dcas-noe-differentiators";
const LIST_AGGREGATES_FILE = "civil_service_list_aggregates.json";
const LIST_DEPTH_CLOSED_FILE = "list_depth_closed_exams.json";
const NOE_DENSIFY_FILE = "noe_fee_salary_densify.json";
const NOE_DIFF_FILE = "noe_differentiators.json";
const ANNUAL_HISTORY_FILE = "annual_schedule_history.json";
const OASY_MAP_FILE = "oasys_exam_map.json";
const INTEREST_TAXONOMY_FILE = "interest_area_taxonomy.json";
/** Bump when densify merge / fee-salary / OASys handoff / differentiator / interest taxonomy materialization changes. */
export const STAFFING_EXAMS_SCHEMA_VERSION = 6;

/**
 * Fail-closed age window for the live KV exams payload (`staffing:exams:v1`).
 * Committed JSON is the last-resort floor; seven days is the Worker KV clock.
 */
export const STAFFING_EXAMS_MAX_AGE_DAYS = 7;

/** Minimum distinct exams expected from the active-list group-by (exam-level only). */
export const STAFFING_EXAMS_LIST_MIN_DISTINCT = 100;

/** Fields that only come from the Notice of Examination / open-competitive path. */
export const NOE_DETAIL_FIELDS = [
  "notice_url",
  "fee",
  "fee_waiver",
  "salary_min",
  "salary_max",
  "salary_note",
  "summary",
  "qualifications",
  "test_method",
  "exam_format",
  "education_level",
  "no_experience_required",
  "residency",
  "residency_required",
  "has_selective_certification",
  "selective_certification_summary",
  "card_leads",
  "noe_body",
];

// Re-export body densify so build callers and tests share one entry.
export {
  applyNoeFeeSalaryFromBody,
  parseNoeFeeSalaryFromBody,
  toMoneyAmount,
  extractNoeExamNumbers,
} from "../worker/src/lib/noe_fee_salary.mjs";

/**
 * Merge NOE body densify records onto exams missing structured fee/salary.
 * Never overwrites a non-null fee (incl. 0) or salary_min from open-competitive / prior.
 * @param {object} exam
 * @param {object|null|undefined} densifyRow
 * @returns {object}
 */
export function applyNoeDensifyRecord(exam, densifyRow) {
  if (!exam || !densifyRow) return exam;
  const out = { ...exam };
  let changed = false;
  if (out.fee == null && densifyRow.fee != null) {
    out.fee = densifyRow.fee;
    changed = true;
  }
  // Open-competitive (or a retained notice declaration) may already record that
  // the NOE states no yearly minimum. Multi-exam densify must not invent one.
  const salaryDeclaredAbsent = Boolean(out.salary_publication);
  if (
    !salaryDeclaredAbsent
    && (out.salary_min == null || out.salary_min === "")
    && densifyRow.salary_min != null
    && densifyRow.salary_min !== ""
  ) {
    out.salary_min = densifyRow.salary_min;
    changed = true;
  }
  if (
    !salaryDeclaredAbsent
    && (out.salary_max == null || out.salary_max === "")
    && densifyRow.salary_max != null
    && densifyRow.salary_max !== ""
  ) {
    out.salary_max = densifyRow.salary_max;
    changed = true;
  }
  if (!salaryDeclaredAbsent && !out.salary_note && densifyRow.salary_note) {
    out.salary_note = densifyRow.salary_note;
    changed = true;
  }
  if (!out.notice_url && densifyRow.notice_url) {
    out.notice_url = densifyRow.notice_url;
    changed = true;
  }
  if (!changed) return exam;
  const sources = [...new Set([...(out.sources || []), NOE_ID, NOE_DENSIFY_ID])];
  out.sources = sources;
  if (densifyRow.densify_method) out.fee_salary_densify = densifyRow.densify_method;
  return out;
}

/** Prose retained when a linked NOE omits a yearly minimum salary. */
export const NOE_UNSTATED_ANNUAL_SALARY =
  "The notice does not state a minimum annual salary for this title.";

/**
 * Count exams with both fee and salary_min present (fee 0 counts).
 * @param {Array<object>} exams
 * @returns {{ total: number, both: number, rate: number }}
 */
export function feeSalaryNonNullStats(exams = []) {
  const total = exams.length;
  const both = exams.filter(
    (e) => e && e.fee != null && e.salary_min != null && e.salary_min !== "",
  ).length;
  return {
    total,
    both,
    rate: total ? both / total : 0,
  };
}

/** Cached taxonomy for classifyInterest(title) call sites that omit an explicit map. */
let _taxonomyCache = null;
let _compiledRulesCache = null;

/**
 * Load the committed interest-area mapping (data, not code).
 * Accepts a preloaded object, returns the cache, or reads the committed file
 * synchronously so unit fixtures that call buildArtifact without a taxonomy
 * still get the same mapping as production rebuilds.
 * @param {object|null} [taxonomy] optional preloaded taxonomy
 * @returns {object}
 */
export function loadInterestTaxonomy(taxonomy = null) {
  if (taxonomy && typeof taxonomy === "object") {
    const check = validateInterestTaxonomy(taxonomy);
    assert(check.ok, `interest taxonomy invalid: ${check.errors.join("; ")}`);
    _taxonomyCache = taxonomy;
    _compiledRulesCache = compileTitleRules(taxonomy);
    return taxonomy;
  }
  if (_taxonomyCache) return _taxonomyCache;
  // Sync read of the committed mapping — keeps pure buildArtifact call sites
  // (unit fixtures) aligned with production without requiring every test to
  // thread the file through.
  const raw = JSON.parse(readFileSync(path.join(SOURCE_DIR, INTEREST_TAXONOMY_FILE), "utf8"));
  const check = validateInterestTaxonomy(raw);
  assert(check.ok, `interest taxonomy invalid: ${check.errors.join("; ")}`);
  _taxonomyCache = raw;
  _compiledRulesCache = compileTitleRules(raw);
  return raw;
}

/**
 * Classify an exam title (or exam row) into an interest-area id.
 * Mapping lives in site/data/exam_sources/interest_area_taxonomy.json.
 * @param {string|object} titleOrExam
 * @param {object|null} [taxonomy]
 * @returns {string}
 */
export function classifyInterest(titleOrExam, taxonomy = null) {
  const map = taxonomy || _taxonomyCache;
  if (!map) {
    // Offline unit fixtures may call before load — fall back to empty map → "other"
    // only when no cache; production build always loads the committed file first.
    return classifyInterestFromTaxonomy(titleOrExam, { default_area: "other", areas: [], title_rules: [] });
  }
  const rules = taxonomy ? compileTitleRules(taxonomy) : (_compiledRulesCache || compileTitleRules(map));
  return classifyInterestFromTaxonomy(titleOrExam, map, { compiledRules: rules });
}

export function isoDate(value) {
  return value ? String(value).slice(0, 10) : null;
}

/**
 * Classify publisher eligibility for the public "Anyone who qualifies" filter.
 * Fail closed: only an explicit open-competitive signal becomes public. Promotion,
 * city-employee, title-restricted, or unrecognized labels stay out of that filter.
 * Ambiguous / missing evidence is `unknown` — never silently treated as public.
 */
export function eligibilityFor(row) {
  const field = String(row.open_competitive_promotion || "").trim();
  const title = String(row.exam_title || row.title || "");
  const promoTitle = /\(prom\)/i.test(title);
  const promoField = /promotion/i.test(field);
  const openField = /open[\s-]*competitive/i.test(field);
  const internalField = /\b(?:city\s+employees?|employees?\s+only|promotional|internal(?:\s+only)?|restricted|incumbents?)\b/i.test(field);

  if (promoField || promoTitle || internalField) {
    // Conflicting open + internal/promotional wording without a clear promo class.
    if (openField && !(promoField || promoTitle)) return "unknown";
    return "promotion";
  }
  if (openField) return "open_competitive";
  return "unknown";
}

export function scheduleStatus(row) {
  const raw = String(row.open_competitive_promotion || row.application_notes || row.notes || "").toLowerCase();
  if (raw.includes("cancel")) return "canceled";
  if (raw.includes("postpon")) return "postponed";
  return "scheduled";
}

export function sourceAgeDays(source, today) {
  const sourceDate = source.verified_at || source.data_current_as_of || source.fetched_at || source.data_publication_date;
  if (!sourceDate) return Infinity;
  const sourceEpoch = Date.parse(`${sourceDate}T00:00:00Z`);
  const todayEpoch = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(sourceEpoch) || !Number.isFinite(todayEpoch)) return Infinity;
  return Math.max(0, Math.floor((todayEpoch - sourceEpoch) / 86_400_000));
}

export function assertSourceFresh(source, today) {
  assert(source && source.id, `${JSON.stringify(source)}: source missing id`);
  assert(Number.isFinite(source.stale_after_days) && source.stale_after_days > 0, `${source.id}: stale_after_days must be positive`);
  const age = sourceAgeDays(source, today);
  assert(age <= source.stale_after_days, `${source.id}: source is stale (${age} days; limit ${source.stale_after_days})`);
}

/**
 * Freshest publisher calendar day among schedule vintage + active-list establishment.
 * Keeps annual `data_current_as_of` semantics on the annual source while the artifact
 * top-level stamp can advance when the civil-service list moves.
 */
export function staffingArtifactDataCurrentAsOf({ annual, activeList, listAggregates } = {}) {
  const candidates = [
    isoDate(annual?.source?.data_current_as_of),
    isoDate(activeList?.summary?.latest_established),
    isoDate(listAggregates?.summary?.latest_established),
    isoDate(listAggregates?.source?.data_current_as_of),
  ].filter(Boolean);
  return candidates.sort().at(-1) || null;
}

/**
 * Newest retrieval stamp among the sources the artifact actually carries.
 *
 * This is the only top-level vintage that moves with the daily acquisition itself.
 * `data_current_as_of` / `list_current_as_of` track DCAS establishing an eligible
 * list, and `annual_schedule_current_as_of` tracks the published schedule vintage —
 * all three are upstream publication events that legitimately pause for weeks while
 * the acquisition keeps running, so none of them can measure refresh freshness.
 *
 * Only retrieval stamps count. `data_publication_date` and `data_current_as_of` are
 * publisher claims about the data, not records of when this project fetched it.
 */
export function staffingSourcesRetrievedAsOf(sources) {
  return (Array.isArray(sources) ? sources : [])
    .flatMap((source) => [source?.fetched_at, source?.verified_at, source?.observed_on])
    .map((value) => isoDate(value))
    .filter(Boolean)
    .sort()
    .at(-1) || null;
}

export function staffingListCurrentAsOf({ activeList, listAggregates } = {}) {
  return (
    isoDate(listAggregates?.summary?.latest_established)
    || isoDate(activeList?.summary?.latest_established)
    || isoDate(listAggregates?.source?.data_current_as_of)
    || isoDate(activeList?.source?.data_current_as_of)
    || null
  );
}

/**
 * Serve-publish drift findings for the committed staffing exams artifact.
 * Age is measured against open_window_as_of / generated_at (build clock), not the
 * slower annual-schedule vintage alone.
 */
export function staffingExamsServeGateFindings(artifact, opts = {}) {
  const findings = [];
  const maxAge = Number.isFinite(Number(opts.maxAgeDays))
    ? Number(opts.maxAgeDays)
    : STAFFING_EXAMS_MAX_AGE_DAYS;
  const minDistinct = Number.isFinite(Number(opts.minDistinctExams))
    ? Number(opts.minDistinctExams)
    : STAFFING_EXAMS_LIST_MIN_DISTINCT;
  const nowDay = isoDate(
    opts.now instanceof Date
      ? opts.now.toISOString()
      : (opts.now || opts.today || new Date().toISOString()),
  );
  if (!artifact || typeof artifact !== "object") {
    return ["staffing exams serve artifact is missing"];
  }
  if (!Number.isFinite(maxAge) || maxAge <= 0) {
    findings.push("staffing exams serve has no finite max_age_days contract");
  }
  const stamped = isoDate(
    artifact.open_window_as_of || artifact.generated_at || artifact.data_current_as_of,
  );
  if (!stamped) {
    findings.push("staffing exams serve missing open_window_as_of/generated_at");
  } else if (!nowDay) {
    findings.push("staffing exams serve check received an invalid now value");
  } else {
    const age = sourceAgeDays({ fetched_at: stamped }, nowDay);
    if (age > maxAge) {
      findings.push(
        `staffing exams serve age ${age}d exceeds max ${maxAge}d (stamped ${stamped})`,
      );
    }
  }
  if (!artifact.data_current_as_of) {
    findings.push("staffing exams serve missing data_current_as_of");
  }
  if (!isoDate(artifact.list_current_as_of)) {
    findings.push("staffing exams serve missing list_current_as_of");
  }
  if (!isoDate(artifact.open_window_as_of)) {
    findings.push("staffing exams serve missing open_window_as_of");
  }
  // Fetch freshness for the active-list source (not latest_established — that can
  // pause when DCAS establishes no new lists even while the snapshot still refreshes).
  const listSource = (Array.isArray(artifact.sources) ? artifact.sources : [])
    .find((source) => source?.id === "dcas-active-civil-service-list"
      || source?.dataset_id === ACTIVE_LIST_ID);
  const listFetched = isoDate(listSource?.fetched_at || artifact.list_aggregates?.source?.fetched_at);
  if (!listFetched) {
    findings.push("staffing exams serve missing active-list fetched_at");
  } else if (nowDay) {
    const fetchAge = sourceAgeDays({ fetched_at: listFetched }, nowDay);
    if (fetchAge > maxAge) {
      findings.push(
        `staffing exams active-list fetch age ${fetchAge}d exceeds max ${maxAge}d (${listFetched})`,
      );
    }
  }
  const listSummary = artifact.source_checks?.list_aggregates
    || artifact.source_checks?.active_list
    || {};
  const distinct = Number(
    listSummary.distinct_exams
    ?? listSummary.exams_with_list_aggregate
    ?? 0,
  );
  if (!(distinct >= minDistinct)) {
    findings.push(
      `staffing exams list aggregates distinct_exams ${distinct} below minimum ${minDistinct}`,
    );
  }
  const examCount = Array.isArray(artifact.exams) ? artifact.exams.length : 0;
  if (examCount < 100) {
    findings.push(`staffing exams serve exam_count ${examCount} below minimum 100`);
  }
  // Privacy: committed aggregates and exam cards must never carry roster PII keys.
  const sample = [
    ...(Array.isArray(artifact.exams) ? artifact.exams.slice(0, 25) : []),
    ...(Array.isArray(artifact.list_aggregates?.records)
      ? artifact.list_aggregates.records.slice(0, 25)
      : []),
  ];
  for (const row of sample) {
    for (const key of Object.keys(row || {})) {
      if (/first_name|last_name|middle_name|ssn|address|phone|email|list_rank/i.test(key)) {
        findings.push(`staffing exams serve includes PII field ${key}`);
        break;
      }
    }
  }
  return findings;
}

export function assertStaffingExamsServeGate(artifact, opts = {}) {
  const findings = staffingExamsServeGateFindings(artifact, opts);
  if (findings.length) throw new Error(findings.join("; "));
  return true;
}

export function examStatusFor(row, today) {
  if (row.schedule_status === "canceled") return "canceled";
  if (row.schedule_status === "postponed") return "postponed";
  if (!row.application_start || !row.application_end) return "unscheduled";
  if (today < row.application_start) return "upcoming";
  if (today <= row.application_end) return "open";
  return "closed";
}

export function normalizeAnnual(row, taxonomy = null) {
  const title = row.exam_title?.trim();
  const examNumber = String(row.exam_number || "").trim();
  assert(title && /^\d{4}$/.test(examNumber), `invalid annual exam row: ${JSON.stringify(row)}`);
  const exam = {
    exam_number: examNumber,
    title_code: String(row.title_code || "").trim() || null,
    title,
    application_start: isoDate(row.application_period_start),
    application_end: isoDate(row.application_period_end_date),
    eligibility: eligibilityFor(row),
    schedule_status: scheduleStatus(row),
    sources: ["dcas-annual-schedule"],
  };
  exam.interest_area = classifyInterest(exam, taxonomy);
  return exam;
}

function normalizeCurrent(row) {
  const examNumber = String(row.exam_number || "").trim();
  assert(/^\d{4}$/.test(examNumber), `invalid current exam number: ${row.exam_number}`);
  // When a raw NOE body is present, densify missing fee/salary before merge.
  // DCAS open-competitive schedule page is definitionally public eligibility.
  // A cancelled or postponed row carries prose where its dates go. Omitting the
  // window rather than writing nulls lets the annual schedule's dates stand, so
  // the card still says when the exam was to be held.
  const window = {};
  if (row.application_start) window.application_start = isoDate(row.application_start);
  if (row.application_end) window.application_end = isoDate(row.application_end);
  const densified = applyNoeFeeSalaryFromBody({
    exam_number: examNumber,
    ...row,
    ...window,
    schedule_status: scheduleStatus(row),
    eligibility: "open_competitive",
    sources: [
      "dcas-open-competitive",
      NOE_ID,
    ],
  });
  // Drop bulky body from the client artifact once structured fields are filled.
  if (densified.noe_body && densified.fee != null && densified.salary_min != null) {
    const { noe_body: _drop, body: _b, noe_text: _t, ...rest } = densified;
    return rest;
  }
  return densified;
}

function mergeCurrent(annualRow, currentRow, taxonomy = null) {
  const merged = {
    ...annualRow,
    ...currentRow,
    schedule_status: currentRow.schedule_status || annualRow.schedule_status || "scheduled",
  };
  merged.sources = [...new Set([...(annualRow?.sources || []), ...(currentRow?.sources || []), CURRENT_ID, NOE_ID])];
  // Always re-derive from the mapping file so rule edits re-tag without manual overrides.
  merged.interest_area = classifyInterest(merged, taxonomy);
  return merged;
}

/**
 * Keep NOE fee/salary/notice fields when an exam drops off the open-competitive
 * snapshot but remains on the annual schedule. Without this, rebuilds wipe real
 * NOE amounts and the card falls through to a false "city does not publish" gap.
 */
export function retainNoeDetailFields(exam, prior) {
  if (!exam || !prior) return exam;
  const out = { ...exam };
  let retained = false;
  for (const field of NOE_DETAIL_FIELDS) {
    const currentMissing = out[field] == null || out[field] === "";
    const priorHas = prior[field] != null && prior[field] !== "";
    // fee may legitimately be 0 (no application fee) — treat 0 as present.
    if (field === "fee") {
      if (out.fee == null && prior.fee != null) {
        out.fee = prior.fee;
        retained = true;
      }
      continue;
    }
    if (currentMissing && priorHas) {
      out[field] = prior[field];
      retained = true;
    }
  }
  if (retained || out.notice_url || out.fee != null || out.salary_min != null) {
    const sources = [...(out.sources || [])];
    if (out.notice_url || out.fee != null || out.salary_min != null) {
      sources.push(NOE_ID);
      if (prior.sources?.includes(CURRENT_ID)) sources.push(CURRENT_ID);
    }
    out.sources = [...new Set(sources)];
  }
  return out;
}

/**
 * Classify fee/salary absence.
 * - Both present → no gap (NOE path delivered amounts).
 * - notice_url present but a field null → true NOE omit (class b rare).
 * - No NOE in the extract → not yet ingested (class a); annual schedule has no fee columns.
 */
export function feeSalaryGapFor(exam) {
  // Prefer structured fields; densify from body when the open-competitive extract
  // carried raw NOE text without pre-parsed amounts.
  const densified = applyNoeFeeSalaryFromBody(exam);
  const hasFee = densified?.fee != null;
  const hasSalary = densified?.salary_min != null && densified.salary_min !== "";
  if (hasFee && hasSalary) return null;
  const missing = [];
  if (!hasFee) missing.push("fee");
  if (!hasSalary) missing.push("salary_min");
  if (exam?.notice_url) {
    return {
      class: "not_published",
      missing,
      would_appear_in: "the Notice of Examination if DCAS stated the amount",
    };
  }
  return {
    class: "not_yet_ingested",
    missing,
    public_source: {
      name: "DCAS open-competitive exam schedule and Notices of Examination",
      access: "Open-competitive schedule page + linked Notice of Examination PDFs",
      landing_page: "https://www.nyc.gov/site/dcas/employment/exam-schedules-open-competitive-exams.page",
    },
  };
}

export function attachFeeSalaryGap(exam) {
  // Densify from NOE body first so gap classification sees structured amounts.
  const densified = applyNoeFeeSalaryFromBody(exam);
  const { noe_body: _body, body: _b, noe_text: _t, ...withoutBody } = densified;
  const base =
    densified.fee != null && densified.salary_min != null
      ? withoutBody
      : densified;
  const gap = feeSalaryGapFor(base);
  if (!gap) {
    const { fee_salary_gap: _drop, ...rest } = base;
    return { ...rest, fee_salary_gap: null };
  }
  // Class-b gaps must carry the notice's own declaration on the exam row so a
  // title that rolled off the live open-competitive page still records why no
  // yearly minimum appears (instead of an unexplained hole).
  if (gap.class === "not_published" && !base.salary_publication && gap.missing?.includes("salary_min")) {
    return { ...base, salary_publication: NOE_UNSTATED_ANNUAL_SALARY, fee_salary_gap: gap };
  }
  return { ...base, fee_salary_gap: gap };
}

function normalizeOutcome(row) {
  const examNumber = String(row.exam_number || "").trim();
  assert(/^\d{4}$/.test(examNumber), `invalid outcome exam number: ${row.exam_number}`);
  return {
    exam_number: examNumber,
    application_cycle: row.application_cycle || row.cycles || "annual",
    applicant_count: Number(row.applicant_count || row.applicants || 0),
    list_establishment: Number(row.list_establishment || row.list_count || 0),
    certification_count: Number(row.certification_count || row.certified || 0),
    appointment_count: Number(row.appointment_count || row.appointments || 0),
    hire_count: Number(row.hire_count || row.hired || 0),
    published_on: row.published_on || null,
  };
}

function normalizedAmendmentChange(current, prior) {
  const notes = [];
  const fields = [
    ["application_start", "application start date"],
    ["application_end", "application end date"],
    ["schedule_status", "schedule status"],
    ["fee", "application fee"],
    ["salary_min", "minimum salary"],
  ];
  for (const [field, label] of fields) {
    const currentValue = String(current[field] ?? "");
    const priorValue = String(prior[field] ?? "");
    if (currentValue && priorValue && currentValue !== priorValue) {
      notes.push(`${label} changed from ${priorValue} to ${currentValue}`);
    }
  }
  return notes.join("; ");
}

function annotateAmendment(exam, prior) {
  const change = normalizedAmendmentChange(exam, prior);
  if (!change) return exam;
  const amendment = [prior.amendment, change].filter(Boolean).join(". ");
  return { ...exam, amendment };
}

function markWithdrawnPrior(prior, asOf) {
  if (prior.schedule_status === "canceled") return prior;
  if (examStatusFor(prior, asOf || "2026-07-29") === "closed") return prior;
  const reason = "DCAS annual/current source no longer contains this exam; it is treated as withdrawn until re-listed.";
  return {
    ...prior,
    schedule_status: "canceled",
    amendment: [prior.amendment, reason].filter(Boolean).join(". "),
    sources: [...new Set([...(prior.sources || []), "dcas-annual-schedule", CURRENT_ID, NOE_ID])],
  };
}

function buildOutcomes({ outcomes }) {
  const summary = {
    count: (outcomes.records || []).length,
  };
  return {
    source: outcomes.source,
    records: (outcomes.records || []).map(normalizeOutcome),
    summary,
  };
}

/** Join key is exam_number only. When multiple cycles share a number, prefer the latest published_on. */
export function outcomesByExamNumber(outcomeRecords) {
  const map = new Map();
  for (const row of outcomeRecords || []) {
    const normalized = normalizeOutcome(row);
    const existing = map.get(normalized.exam_number);
    if (!existing) {
      map.set(normalized.exam_number, normalized);
      continue;
    }
    const existingOn = existing.published_on || "";
    const nextOn = normalized.published_on || "";
    if (nextOn >= existingOn) map.set(normalized.exam_number, normalized);
  }
  return map;
}

/**
 * Attach a per-exam outcome object (or null) so cards never live-fetch the outcomes table.
 * Gap class is decided only after the list-aggregate join (see joinOutcomesAndListOntoExam):
 * public annual + list sources exist, so a miss is not automatically "city does not publish".
 *
 * Cycle-aware: refuse outcomes whose published_on is on or before application_end
 * for non-continuous exams (exam numbers name one filing cycle).
 */
export function joinOutcomeOntoExam(exam, outcomeMap) {
  const matched = outcomeMap.get(exam.exam_number) || null;
  if (!matched || !outcomeBelongsToExamCycle(exam, matched)) {
    return {
      ...exam,
      outcome: null,
      // Placeholder until list join runs; joinOutcomesAndListOntoExam rewrites this.
      outcome_gap: {
        class: "not_yet_ingested",
        pending_stage: "list_establishment",
        ...(matched
          ? { reason: "cycle_mismatch", rejected_published_on: matched.published_on || null }
          : {}),
      },
    };
  }
  const { exam_number: _examNumber, ...counts } = matched;
  return {
    ...exam,
    outcome: counts,
    outcome_gap: null,
  };
}

/**
 * Attach privacy-safe Civil Service List aggregates (list_count + dates only).
 * Never copies per-applicant fields. When annual outcomes are absent but a list
 * is established, cards can render post-list depth without inventing hire counts.
 *
 * Cycle-aware: refuse list rows whose established_date is on or before application_end
 * for non-continuous exams.
 */
export function joinListAggregateOntoExam(exam, listIndex) {
  const hit = joinExamToListAggregate(exam.exam_number, listIndex);
  if (!hit) {
    return {
      ...exam,
      list_aggregate: null,
    };
  }
  const candidate = {
    list_count: hit.list_count,
    established_date: hit.established_date,
    extension_date: hit.extension_date,
    title_count: hit.title_count,
    source_id: "dcas-active-civil-service-list",
  };
  if (!listAggregateBelongsToExamCycle(exam, candidate)) {
    return {
      ...exam,
      list_aggregate: null,
    };
  }
  return {
    ...exam,
    list_aggregate: candidate,
  };
}

/**
 * Prefer full annual outcome counts; else list-size depth; else class-(a) gap.
 *
 * Public sources (DCAS annual outcomes publication + Civil Service List Open Data)
 * exist for aggregate post-cycle depth. An empty slot is incomplete join / cycle
 * pending — never a false class-(b) "city does not publish" withhold. Individual
 * scores stay class-(b) elsewhere (exam-outcome-individual).
 *
 * Cycle membership is enforced in the per-source join helpers so open application
 * windows never paint list / cert / hire events from a different (or invented) cycle.
 */
export function joinOutcomesAndListOntoExam(exam, outcomeMap, listIndex) {
  const withOutcome = joinOutcomeOntoExam(exam, outcomeMap);
  const withList = joinListAggregateOntoExam(withOutcome, listIndex);
  if (withList.outcome) {
    return { ...withList, outcome_gap: null };
  }
  if (withList.list_aggregate && Number(withList.list_aggregate.list_count) > 0) {
    // list_joined UI path — no gap claim that the city withheld aggregates.
    return { ...withList, outcome_gap: null };
  }
  return {
    ...withList,
    outcome_gap: {
      class: "not_yet_ingested",
      pending_stage: "list_establishment",
      public_sources: [
        "dcas-annual-exam-outcomes",
        "dcas-active-civil-service-list",
      ],
      ...(withOutcome.outcome_gap?.reason
        ? {
            reason: withOutcome.outcome_gap.reason,
            rejected_published_on: withOutcome.outcome_gap.rejected_published_on || null,
          }
        : {}),
    },
  };
}

/** Re-export for tests / flywheel class measurement. */
export { measureExamTemporalIncoherence, outcomeBelongsToExamCycle, listAggregateBelongsToExamCycle };

/** Closed annual rows retained so list_aggregate joins survive FY snapshot roll-forward. */
export function normalizeListDepthClosed(row, taxonomy = null) {
  const raw = String(row.exam_number || "").trim();
  const examNumber = /^\d+$/.test(raw) ? raw.padStart(4, "0") : raw;
  assert(/^\d{4}$/.test(examNumber), `invalid list-depth exam number: ${row.exam_number}`);
  const title = String(row.title || row.exam_title || "").trim();
  assert(title, `list-depth exam ${examNumber} missing title`);
  const exam = {
    exam_number: examNumber,
    title_code: String(row.title_code || "").trim() || null,
    title,
    application_start: isoDate(row.application_start || row.application_period_start),
    application_end: isoDate(row.application_end || row.application_period_end_date),
    eligibility: row.eligibility || eligibilityFor(row),
    schedule_status: "scheduled",
    sources: ["dcas-annual-closed-list-depth", "dcas-active-civil-service-list"],
    list_depth: true,
  };
  exam.interest_area = classifyInterest(exam, taxonomy);
  return exam;
}

function normalizeOutcomeSourceOutdatedCheck(source) {
  const publicationDate = source?.verified_at || source?.data_publication_date || source?.fetched_at;
  assert(publicationDate, `${source?.id || "source"}: outcomes source lacks a publication date`);
}

export function buildArtifact({
  annual,
  current,
  activeList,
  cityRecord,
  outcomes,
  listAggregates,
  eligibleListUtilization,
  annualHistory,
  listDepthClosed,
  noeDensify,
  noeDifferentiators,
  oasysMap,
  interestTaxonomy,
  priorArtifact,
  today,
}) {
  const generatedAt = today || new Date().toISOString().slice(0, 10);
  const taxonomy = loadInterestTaxonomy(interestTaxonomy);
  const latestSourceAt = [
    annual.source.fetched_at,
    current.source.verified_at,
    activeList.source.fetched_at,
    cityRecord.source.fetched_at,
    outcomes.source.fetched_at,
    outcomes.source.verified_at,
    outcomes.source.data_publication_date,
    listAggregates?.source?.fetched_at,
    listDepthClosed?.source?.fetched_at,
    noeDensify?.source?.fetched_at,
    noeDensify?.source?.verified_at,
    oasysMap?.source?.fetched_at,
  ]
    .filter(Boolean).sort().at(-1);

  const oasysByNumber = new Map(
    (oasysMap?.records || []).map((row) => [String(row.exam_number).padStart(4, "0"), row]),
  );

  const prior = new Map((priorArtifact?.exams || []).map((exam) => [exam.exam_number, exam]));

  const exams = new Map();
  for (const row of annual.records) {
    const normalized = normalizeAnnual(row, taxonomy);
    exams.set(
      normalized.exam_number,
      normalized,
    );
  }

  for (const row of current.records) {
    const normalized = normalizeCurrent(row);
    const existing = exams.get(normalized.exam_number) || {};
    const merged = mergeCurrent(existing, normalized, taxonomy);
    exams.set(normalized.exam_number, merged);
  }

  // Closed annual exams with list presence: keep post-list depth after the current
  // FY snapshot rolls forward (open 7xxx series has 0% list join by design).
  for (const row of listDepthClosed?.records || []) {
    const normalized = normalizeListDepthClosed(row, taxonomy);
    if (exams.has(normalized.exam_number)) continue;
    exams.set(normalized.exam_number, normalized);
  }

  // Snapshot priors before the mutation loop so retain can see original NOE fields.
  const priorByNumber = new Map((priorArtifact?.exams || []).map((exam) => [exam.exam_number, exam]));

  for (const [examNumber, priorRow] of prior.entries()) {
    const exam = exams.get(examNumber);
    if (exam) {
      const retained = retainNoeDetailFields(exam, priorRow);
      exams.set(examNumber, annotateAmendment(retained, priorRow));
    } else if (
      priorRow.schedule_status !== "canceled"
      && examStatusFor(priorRow, generatedAt) !== "closed"
      // Do not re-withdraw list-depth closed rows when prior still carries them.
      && !priorRow.list_depth
    ) {
      exams.set(examNumber, markWithdrawnPrior(priorRow, generatedAt));
    }
    prior.delete(examNumber);
  }

  // Also retain for exams already merged from current (no-op) and any prior that
  // remained in the map only as annual rows without re-entering the loop above.
  for (const [examNumber, exam] of exams.entries()) {
    const priorRow = priorByNumber.get(examNumber);
    if (priorRow) exams.set(examNumber, retainNoeDetailFields(exam, priorRow));
  }

  // Body densify cache: NOE PDF-parsed fee/salary for exams the open-competitive
  // snapshot does not already cover. Map first so a prior artifact's retained
  // densify amounts can be stripped for an honest before-rate.
  const densifyByNumber = new Map(
    (noeDensify?.records || []).map((row) => [String(row.exam_number).padStart(4, "0"), row]),
  );

  // Strip densify-only amounts retained from a prior artifact so the before rate
  // measures open-competitive/hand-structured NOE only (not a previous densify pass).
  // retainNoeDetailFields keeps fee/salary but may drop fee_salary_densify / densify
  // source ids — key off densify cache membership + no CURRENT_ID instead.
  for (const [examNumber, exam] of exams.entries()) {
    const sources = exam.sources || [];
    if (!densifyByNumber.has(examNumber)) continue;
    if (sources.includes(CURRENT_ID)) continue; // open-competitive path owns structured amounts
    const { fee: _f, salary_min: _s, salary_max: _x, salary_note: _n, fee_salary_densify: _d, ...rest } = exam;
    exams.set(examNumber, {
      ...rest,
      fee: null,
      salary_min: null,
      salary_max: null,
      salary_note: null,
      notice_url: null,
      sources: sources.filter((s) => s !== NOE_DENSIFY_ID && s !== NOE_ID),
    });
  }

  // Pre-densify fee/salary non-null rate (open-competitive + retained only).
  const beforeDensifyStats = feeSalaryNonNullStats([...exams.values()]);

  let densifyApplied = 0;
  for (const [examNumber, exam] of exams.entries()) {
    const densified = applyNoeDensifyRecord(exam, densifyByNumber.get(examNumber));
    if (densified !== exam) densifyApplied += 1;
    // A notice that declares no yearly minimum must not keep densified salaries
    // from a multi-exam PDF sibling or a prior retain path.
    if (densified.salary_publication && densified.salary_min != null) {
      const { salary_min: _s, salary_max: _x, salary_note: _n, ...rest } = densified;
      exams.set(examNumber, { ...rest, salary_min: null, salary_max: null, salary_note: null });
    } else {
      exams.set(examNumber, densified);
    }
  }

  // Differentiator densify: exam format, quals, residency, filter facets, card leads.
  // Fill-only — never overwrites structured open-competitive / fee densify amounts.
  const diffByNumber = new Map(
    (noeDifferentiators?.records || []).map((row) => [
      String(row.exam_number).padStart(4, "0"),
      row,
    ]),
  );
  const corpusLeads = Object.fromEntries(
    (noeDifferentiators?.records || [])
      .filter((row) => Array.isArray(row.card_leads) && row.card_leads.length)
      .map((row) => [String(row.exam_number).padStart(4, "0"), row.card_leads]),
  );
  let diffApplied = 0;
  for (const [examNumber, exam] of exams.entries()) {
    const withDiff = applyNoeDifferentiatorRecord(exam, diffByNumber.get(examNumber));
    if (withDiff !== exam) diffApplied += 1;
    exams.set(examNumber, stampExamDifferentiatorFacets(withDiff, corpusLeads));
  }

  const outcomeMap = outcomesByExamNumber(outcomes.records);
  const listIndex = buildListAggregateIndex(listAggregates?.records || []);
  // Source rows are already normalized from the registered DCAS schedule/NOE inputs above.
  const baseRecords = Array.from(exams.values())
    .map((exam) => attachFeeSalaryGap(joinOutcomesAndListOntoExam(exam, outcomeMap, listIndex)))
    .map((exam) => attachOasysDeepLink(exam, oasysByNumber))
    .map((exam) => stampExamDifferentiatorFacets(exam, corpusLeads))
    .sort((a, b) => {
      const ad = a.application_start || "9999-12-31";
      const bd = b.application_start || "9999-12-31";
      return ad.localeCompare(bd) || a.title.localeCompare(b.title) || a.exam_number.localeCompare(b.exam_number);
    });

  const historicalScheduleRows = annualHistory?.records || annual.records || [];
  const pairBuild = buildScheduleListPairs(historicalScheduleRows, listAggregates?.records || []);
  const lagModel = buildStaffingLagModel(pairBuild.pairs);
  const lagBacktest = buildStaffingListBacktest(pairBuild.pairs);
  const generatedInstant = `${generatedAt}T00:00:00Z`;
  const records = baseRecords.map((exam) => attachStaffingListForecast(exam, lagModel, {
    publicProjection: lagBacktest.scorecard.public_projection,
    generatedAt: generatedInstant,
  }));
  const utilizationRecords = eligibleListUtilization?.records || [];
  for (let i = 0; i < records.length; i += 1) {
    const rows = utilizationRowsForExam(eligibleListUtilization, records[i].exam_number);
    if (rows.length) {
      records[i] = {
        ...records[i],
        eligible_list_utilization: {
          status: "linked",
          row_count: rows.length,
          source_id: eligibleListUtilization.source?.id || "dcas-eligible-list-utilization",
          dataset_id: eligibleListUtilization.source?.dataset_id || "qjzt-ytn9",
          vintage: eligibleListUtilization.source?.observed_on || null,
        },
      };
    }
  }
  // Final interest-area stamp from the mapping file (overrides retained prior tags).
  for (let i = 0; i < records.length; i += 1) {
    const exam = records[i];
    records[i] = {
      ...exam,
      interest_area: classifyInterest(exam, taxonomy),
    };
  }

  const oasysDeepCount = records.filter((e) => e.application_handoff_mode === "deep").length;
  const formatCount = records.filter((e) => e.exam_format).length;
  const emittedPredictions = records
    .map((exam) => exam.list_establishment_forecast?.prediction)
    .filter(Boolean);

  normalizeOutcomeSourceOutdatedCheck(outcomes.source);

  const afterDensifyStats = feeSalaryNonNullStats(records);
  const listSource = listAggregates?.source || activeList.source;
  const listJoinedCount = records.filter((e) => e.list_aggregate && Number(e.list_aggregate.list_count) > 0).length;
  const cycleCoherence = measureExamTemporalIncoherence(records);
  const interestTaxonomyIndex = buildInterestTaxonomyIndex(records, taxonomy, generatedAt);
  const areaIds = interestAreaIds(taxonomy);
  const sources = [current.source, annual.source, activeList.source, cityRecord.source, outcomes.source];
  if (annualHistory?.source) sources.push(annualHistory.source);
  if (noeDensify?.source) sources.push(noeDensify.source);
  if (noeDifferentiators?.source) sources.push(noeDifferentiators.source);
  if (oasysMap?.source) sources.push(oasysMap.source);
  if (eligibleListUtilization?.source) sources.push(eligibleListUtilization.source);

  const listCurrentAsOf = staffingListCurrentAsOf({ activeList, listAggregates });
  const dataCurrentAsOf = staffingArtifactDataCurrentAsOf({
    annual,
    activeList,
    listAggregates,
  }) || annual.source.data_current_as_of || null;

  return {
    schema_version: STAFFING_EXAMS_SCHEMA_VERSION,
    generated_at: latestSourceAt,
    // Newest retrieval stamp across the disclosed sources: the vintage the daily
    // acquisition moves. First-class freshness is measured here, not on the
    // publisher clocks below, which pause between upstream publication events.
    sources_retrieved_as_of: staffingSourcesRetrievedAsOf(sources),
    // Freshest publisher clock across annual schedule vintage + active-list establishment.
    data_current_as_of: dataCurrentAsOf,
    // Active civil-service list establishment frontier (exam-level aggregates only).
    list_current_as_of: listCurrentAsOf,
    // Calendar day used for open/upcoming/closed window classification at build time.
    open_window_as_of: generatedAt,
    annual_schedule_current_as_of: isoDate(annual.source.data_current_as_of),
    // Backward-compatible ordered id list for the Staffing interest filter.
    interest_areas: areaIds,
    // Full taxonomy + per-area exam lists with open-window state.
    // Alerts-by-area is a separate gated product surface (see interest_taxonomy.alerts_surface).
    interest_taxonomy: interestTaxonomyIndex,
    sources,
    source_checks: {
      active_list: activeList.summary,
      city_record: cityRecord.summary,
      list_aggregates: listAggregates?.summary || {
        distinct_exams: listIndex.size ? new Set([...listIndex.values()].map((r) => r.exam_number)).size : 0,
      },
      list_depth_closed: {
        count: (listDepthClosed?.records || []).length,
        list_joined: listJoinedCount,
      },
      noe_fee_salary_densify: {
        densify_records: densifyByNumber.size,
        densify_applied: densifyApplied,
        fee_salary_non_null_before: beforeDensifyStats,
        fee_salary_non_null_after: afterDensifyStats,
      },
      oasys_exam_map: {
        source_id: OASY_SOURCE_ID,
        map_records: oasysByNumber.size,
        exams_deep_linked: oasysDeepCount,
        exams_landing: records.length - oasysDeepCount,
      },
      noe_differentiators: {
        densify_records: diffByNumber.size,
        densify_applied: diffApplied,
        exams_with_format: formatCount,
        corpus: noeDifferentiators?.corpus || null,
      },
      interest_taxonomy: {
        mapping_file: INTEREST_TAXONOMY_FILE,
        area_count: areaIds.length,
        tagged_non_other: interestTaxonomyIndex.summary.tagged_non_other,
        exam_count: interestTaxonomyIndex.summary.exam_count,
      },
      eligible_list_utilization: {
        eligible: eligibleListUtilization?.coverage?.eligible ?? records.length,
        linked: eligibleListUtilization?.coverage?.linked ?? 0,
        rate: eligibleListUtilization?.coverage?.rate ?? 0,
        rows: utilizationRecords.length,
        source_id: eligibleListUtilization?.source?.id || "dcas-eligible-list-utilization",
        dataset_id: eligibleListUtilization?.source?.dataset_id || "qjzt-ytn9",
        vintage: eligibleListUtilization?.source?.observed_on || null,
      },
    },
    outcomes: buildOutcomes({ outcomes }),
    exam_cycle_coherence: {
      metric: cycleCoherence.metric,
      exam_cycle_temporal_incoherence_count: cycleCoherence.exam_cycle_temporal_incoherence_count,
      exam_count: cycleCoherence.exam_count,
      rate: cycleCoherence.rate,
      // Compact findings for receipts (exam numbers only — no PII).
      incoherent_exam_numbers: cycleCoherence.findings.map((f) => f.exam_number).filter(Boolean),
    },
    list_aggregates: {
      source: {
        id: listSource.id || "dcas-active-civil-service-list",
        name: listSource.name || "Civil Service List (Active) — exam-level aggregates only",
        dataset_id: listSource.dataset_id || ACTIVE_LIST_ID,
        landing_page: listSource.landing_page || `https://data.cityofnewyork.us/d/${ACTIVE_LIST_ID}`,
        fetched_at: listSource.fetched_at || activeList.source.fetched_at,
        privacy: "Only exam-level counts and list dates are retained; candidate records and names are not copied.",
      },
      summary: {
        ...(listAggregates?.summary || { distinct_exams: 0 }),
        exams_with_list_aggregate: listJoinedCount,
      },
    },
    list_establishment_prediction: {
      schema: "cityscroll.prediction.v0",
      join: pairBuild.join,
      model: publicStaffingModelReport(lagModel),
      backtest: {
        protocol: "train establishment events through 2024; score lists established in 2025–2026 for exams already open at 2025-01-01",
        training_pairs: lagBacktest.training_pairs,
        scoring_pairs: lagBacktest.scoring_pairs,
        scorecard: lagBacktest.scorecard,
      },
      emitted_predictions: emittedPredictions.length,
      privacy: "Per-exam aggregates only; no applicant rows, names, scores, or list ranks.",
    },
    list_establishment_predictions: emittedPredictions,
    eligible_list_utilization: eligibleListUtilization || {
      schema_version: 1,
      source: { id: "dcas-eligible-list-utilization", dataset_id: "qjzt-ytn9" },
      coverage: { eligible: records.length, linked: 0, rate: 0 },
      records: [],
    },
    exams: records,
  };
}

async function readJson(name) {
  return JSON.parse(await readFile(path.join(SOURCE_DIR, name), "utf8"));
}

async function readJsonOptional(name) {
  try {
    return await readJson(name);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function stableJson(value) {
  return JSON.stringify(value, null, 2) + "\n";
}

/**
 * Open data reads answer a passing 503 now and then; one of them on December 31, 2026 left the night
 * without its exam lists. A server error or 429 is asked again, one request at a time, after a growing
 * wait or the wait the publisher names in Retry-After. A wait longer than RETRY_AFTER_LIMIT_MS, or a
 * publisher still failing after FETCH_ATTEMPTS, stops the read with the status and the url.
 */
export const FETCH_ATTEMPTS = 4;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const FETCH_BACKOFF_MS = 2000;
const RETRY_AFTER_LIMIT_MS = 60_000;

function retryAfterMs(response, nowMs) {
  const value = response.headers?.get?.("retry-after");
  if (value == null || String(value).trim() === "") return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

export async function fetchJson(url, {
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(url, { headers: { "user-agent": "cityscroll-build/1.0" } });
    if (response.ok) return response.json();
    const failure = `${response.status} ${response.statusText}: ${url}`;
    if (!RETRYABLE_STATUSES.has(response.status)) throw new Error(failure);
    if (attempt >= FETCH_ATTEMPTS) throw new Error(`${failure} (after ${FETCH_ATTEMPTS} attempts)`);
    const asked = retryAfterMs(response, now());
    if (asked !== null && asked > RETRY_AFTER_LIMIT_MS) {
      throw new Error(`${failure} (Retry-After asks ${Math.ceil(asked / 1000)}s, longer than this read waits)`);
    }
    await response.body?.cancel?.().catch(() => {});
    await sleep(asked ?? FETCH_BACKOFF_MS * (2 ** (attempt - 1)));
  }
}

function sodaUrl(id, params) {
  return `https://data.cityofnewyork.us/resource/${id}.json?${new URLSearchParams(params)}`;
}

/**
 * Privacy-safe SODA group-by for Civil Service List (Active).
 * Retains only exam_no + list_count + dates + title_count — never roster rows.
 */
export async function fetchCivilServiceListAggregates({ fetchedAt } = {}) {
  const day = fetchedAt || new Date().toISOString().slice(0, 10);
  const rawRows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await fetchJson(sodaUrl(ACTIVE_LIST_ID, {
      "$select": [
        "exam_no",
        "count(*) as list_count",
        "max(established_date) as established_date",
        "max(extension_date) as extension_date",
        "count(distinct list_title_code) as title_count",
      ].join(","),
      "$group": "exam_no",
      "$order": "exam_no",
      "$limit": "1000",
      "$offset": String(offset),
    }));
    rawRows.push(...page);
    if (page.length < 1000) break;
  }
  const records = rawRows.map((row) => {
    const examNo = String(row.exam_no || "").trim();
    assert(examNo, `active list aggregate missing exam_no: ${JSON.stringify(row)}`);
    return {
      exam_number: examNo,
      exam_no_raw: examNo,
      list_count: Number(row.list_count || 0),
      established_date: isoDate(row.established_date),
      extension_date: isoDate(row.extension_date),
      title_count: Number(row.title_count || 0) || 0,
    };
  });
  // Index validates the PII hard rule before we commit the snapshot.
  buildListAggregateIndex(records);
  const latestEstablished = records
    .map((row) => row.established_date)
    .filter(Boolean)
    .sort()
    .at(-1) || null;
  const totalListRows = records.reduce((sum, row) => sum + Number(row.list_count || 0), 0);
  return {
    source: {
      id: "dcas-active-civil-service-list",
      name: "Civil Service List (Active) — exam-level aggregates only",
      dataset_id: ACTIVE_LIST_ID,
      url: `https://data.cityofnewyork.us/resource/${ACTIVE_LIST_ID}.json`,
      landing_page: `https://data.cityofnewyork.us/d/${ACTIVE_LIST_ID}`,
      fetched_at: day,
      // Freshness for --check uses fetched_at (snapshot age). latest_established is a
      // world-fact on summary/artifact.list_current_as_of — it can pause for days.
      refresh_cadence: "Daily",
      stale_after_days: 3,
      privacy: "Per-applicant rows and names are never retained. Only exam-level counts and list dates from group-by.",
    },
    summary: {
      distinct_exams: records.length,
      total_list_rows_sum: totalListRows,
      latest_established: latestEstablished,
    },
    records,
  };
}

const NOTICE_FETCH_DELAY_MS = 1200;

/**
 * Read the amounts each open exam's Notice of Examination states.
 *
 * The notices are fetched politely and sequentially from the City's own
 * application system. Only labelled, structured amounts are taken; the
 * reviewed prose that describes a job stays out of this path.
 */
async function readNoticeDetail(oasysRows) {
  const detail = new Map();
  let last = 0;
  for (const row of Array.isArray(oasysRows) ? oasysRows : []) {
    const examNumber = String(row?.examNumber ?? "").trim();
    const examId = row?.examId;
    if (!/^\d{4}$/.test(examNumber) || examId == null) continue;
    const wait = NOTICE_FETCH_DELAY_MS - (Date.now() - last);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    let html;
    try {
      ({ text: html } = await fetchText(oasysNoeUrl(examId)));
    } catch (error) {
      console.warn(`notice ${examNumber} not read: ${error.message || error}`);
      continue;
    } finally {
      last = Date.now();
    }
    const text = String(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const money = parseNoeFeeSalaryFromBody(text);
    detail.set(examNumber, {
      ...money,
      test_method: testMethodLabel(examFormatFromNoeText(text).exam_format) || null,
      // The notice printed an amount, but as a rate rather than a yearly salary.
      salary_rate_stated: money.salary_min == null && /current\s+minimum\s+salary\s+is\s+\$/i.test(text),
    });
  }
  return detail;
}

async function fetchText(url) {
  const response = await fetch(url, { headers: { "user-agent": "cityscroll-build/1.0" } });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${url}`);
  return { text: await response.text(), status: response.status };
}

/**
 * Re-read the published DCAS open-competitive schedule and rewrite the
 * committed snapshot plus a dated verification receipt.
 *
 * nyc.gov occasionally refuses unattended requests from build networks, so a
 * failed read is reported and leaves the previous snapshot in place rather
 * than emptying the exam surface. The freshness contract is what surfaces the
 * resulting staleness; this function never invents a verification date.
 */
export async function refreshOpenCompetitiveSnapshot({ fetchedAt } = {}) {
  const day = fetchedAt || new Date().toISOString().slice(0, 10);
  const prior = await readJsonOptional(CURRENT_FILE);
  let page;
  try {
    page = await fetchText(CURRENT_PAGE_URL);
  } catch (error) {
    console.warn(
      `open-competitive schedule not read (${error.message || error}); `
      + "keeping the previously verified snapshot",
    );
    return { refreshed: false, reason: String(error.message || error) };
  }
  let oasysRows = [];
  try {
    oasysRows = await fetchJson(OASY_API_ACTIVE_EXAMS);
  } catch (error) {
    console.warn(`OASys active-exam cross-check unavailable: ${error.message || error}`);
  }
  const pageRows = parseDcasOpenCompetitivePage(page.text, { pageUrl: CURRENT_PAGE_URL });
  const noticeDetail = await readNoticeDetail(oasysRows);
  const built = buildOpenCompetitiveSnapshot({
    pageRows,
    oasysIndex: indexOasysActiveExams(oasysRows),
    noticeDetail,
    prior,
    verifiedAt: day,
    fetchedAt: day,
    pageUrl: CURRENT_PAGE_URL,
  });
  const receipt = {
    schema_version: 1,
    source_contract_id: "dcas-exam-notices",
    authoritative_feed: {
      name: "DCAS Open Competitive Exams for Anyone",
      url: CURRENT_PAGE_URL,
      role: "Authoritative public schedule table for currently open application windows and linked Notices of Examination (NOE) PDFs.",
    },
    cross_check: {
      id: OASY_SOURCE_ID,
      url: OASY_API_ACTIVE_EXAMS,
      rows: Array.isArray(oasysRows) ? oasysRows.length : 0,
      role: "Independent structured listing of open filing windows and application fees; disagreements are recorded, and the published schedule page wins.",
    },
    verified_at: day,
    http_status: page.status,
    page_bytes: Buffer.byteLength(page.text, "utf8"),
    page_sha256: createHash("sha256").update(page.text).digest("hex"),
    observed_exams: built.observed,
    carried_detail_fields: built.carried,
    added_exam_numbers: built.added_exam_numbers,
    dropped_exam_numbers: built.dropped_exam_numbers,
    unstated_annual_salary: built.unstated_annual_salary,
    notices_read: noticeDetail.size,
    oasys_disagreements: built.observed
      .filter((row) => row.oasys_present && row.oasys_agrees === false)
      .map((row) => row.exam_number),
  };
  await mkdir(DENSIFY_RECEIPT_DIR, { recursive: true });
  await writeFile(path.join(SOURCE_DIR, CURRENT_FILE), stableJson(built.snapshot));
  await writeFile(
    path.join(DENSIFY_RECEIPT_DIR, `dcas_open_competitive_${day}.json`),
    stableJson(receipt),
  );
  console.log(
    `refreshed open-competitive snapshot (${built.snapshot.records.length} exams; `
    + `+${built.added_exam_numbers.length} / -${built.dropped_exam_numbers.length}; verified ${day})`,
  );
  return { refreshed: true, receipt };
}

/**
 * The fees and salaries typed in from DCAS notices are current while no notice has changed since they were
 * read. DCAS gives each file's last change, so one question per notice settles it, at least a second apart.
 * A changed notice leaves the date alone: its amounts have to be read again. A notice DCAS has taken down
 * can no longer change.
 */
export async function checkFeeNotices(feeFile, { today, ask = fetch, pauseMs = 1200 }) {
  const read = Date.parse(`${feeFile.source.verified_at}T00:00:00Z`) + 86_400_000;
  const changed = [];
  const taken_down = [];
  const urls = [...new Set(feeFile.records.map((record) => record.notice_url))];
  for (const [index, url] of urls.entries()) {
    if (index) await new Promise((done) => setTimeout(done, pauseMs));
    const response = await ask(url, { method: "HEAD", headers: { "User-Agent": "CityScrollExamNotices/1.0 (+https://cityscroll.org)" } });
    if (response.status === 404 || response.status === 410) { taken_down.push(url); continue; }
    assert(response.ok, `exam notice HTTP ${response.status}: ${url}`);
    const at = Date.parse(response.headers.get("last-modified"));
    assert(Number.isFinite(at), `exam notice gives no last change: ${url}`);
    if (at >= read) changed.push(url);
  }
  if (changed.length) return { changed, taken_down, feeFile };
  return { changed, taken_down, feeFile: { ...feeFile, source: { ...feeFile.source, verified_at: today, notices_asked: urls.length, notices_taken_down: taken_down } } };
}

/** A file read before the City last changed its table, or never asked about since, is read whole. */
export function readAgain(source, changedAt) {
  assert(Number.isFinite(Date.parse(changedAt)), `${source.id}: the City gave no last change`);
  return !source.verified_at || changedAt.slice(0, 10) >= source.fetched_at;
}

/**
 * Three files behind the exam pages were read once by hand and never again. DCAS is asked about each of them
 * every night. `verified_at` is the day it was last asked and `fetched_at` the day its contents were read. The
 * notices of open exams give no last change, and there are only a few, so those are read whole each time.
 * One that cannot be asked keeps its file and its old date, which puts the Exams row on Data health out of date.
 */
async function askLaterSources(today, annualChangedAt) {
  const steps = [
    [ANNUAL_HISTORY_FILE, async (file) => {
      if (readAgain(file.source, annualChangedAt)) await refreshAnnualScheduleHistory(annualChangedAt);
      else await writeFile(path.join(SOURCE_DIR, ANNUAL_HISTORY_FILE), stableJson({ ...file, source: { ...file.source, verified_at: today, publisher_changed_at: annualChangedAt } }));
    }],
    ["noe_differentiators.json", refreshNoticeDetails],
    ["noe_fee_salary_densify.json", async (file) => {
      const { changed, feeFile } = await checkFeeNotices(file, { today });
      if (changed.length) throw new Error(`changed since its amounts were read: ${changed.join(", ")}`);
      await writeFile(path.join(SOURCE_DIR, "noe_fee_salary_densify.json"), stableJson(feeFile));
    }],
  ];
  for (const [file, refresh] of steps) {
    try {
      await refresh(await readJson(file));
    } catch (error) {
      console.warn(`${file} was not read again: ${error.message || error}`);
    }
  }
}

async function refreshSnapshots() {
  const fetchedAt = new Date().toISOString().slice(0, 10);
  await refreshOpenCompetitiveSnapshot({ fetchedAt });
  // The OASys map carries a 3-day window and is asserted below, so the declared
  // acquisition command refreshes it here rather than relying on a separate run.
  // Previously mapped exams are retained: OASys rotates a title off its active
  // list as soon as filing closes, and dropping it would break the apply
  // deep-link on every card for an exam whose list is still being established.
  try {
    await refreshOasysExamMap({ retainPrior: true });
  } catch (error) {
    console.warn(`OASys exam map not refreshed: ${error.message || error}`);
  }
  const annualMeta = await fetchJson(`https://data.cityofnewyork.us/api/views/${ANNUAL_ID}`);
  await askLaterSources(fetchedAt, Number.isFinite(annualMeta.rowsUpdatedAt) ? new Date(annualMeta.rowsUpdatedAt * 1000).toISOString() : null);
  const latestAnnual = (await fetchJson(sodaUrl(ANNUAL_ID, {
    "$select": "max(data_current_as_of) as latest",
  })))[0]?.latest;
  assert(latestAnnual, "annual schedule has no data_current_as_of value");
  const currentRows = await fetchJson(sodaUrl(ANNUAL_ID, {
    "$where": `data_current_as_of='${latestAnnual}'`,
    "$order": "application_period_start asc,exam_title asc",
    "$limit": "500",
  }));
  const annual = {
    source: {
      id: "dcas-annual-schedule",
      name: annualMeta.name,
      dataset_id: ANNUAL_ID,
      url: `https://data.cityofnewyork.us/resource/${ANNUAL_ID}.json`,
      landing_page: `https://data.cityofnewyork.us/d/${ANNUAL_ID}`,
      fetched_at: fetchedAt,
      data_current_as_of: isoDate(currentRows[0]?.data_current_as_of),
      refresh_cadence: "DCAS says the public schedule is updated monthly; Open Data metadata says annual updates and quarterly data changes.",
      // The publisher's monthly/quarterly change claims do not hold: the
      // retained revision history (annual_schedule_history.json) measures
      // 427, 116, 402, 182, and 168 days between the six data_current_as_of
      // vintages from 2023-01-04 to 2026-07-22, with two gaps beyond one
      // year. The limit covers the longest observed interval with margin,
      // staying between the sibling DCAS annual bounds
      // (dcas-eligible-list-utilization at 400, dcas-annual-exam-outcomes at
      // 550). Daily acquisition still picks up any revision the day it
      // posts, and open application windows are driven by the daily-verified
      // open-competitive source, not by this edition's age.
      stale_after_days: 500,
    },
    records: currentRows,
  };

  const activeSummary = (await fetchJson(sodaUrl(ACTIVE_LIST_ID, {
    "$select": "count(*) as candidate_rows,count(distinct exam_no) as distinct_exams,count(distinct list_title_code) as distinct_titles,max(established_date) as latest_established,max(extension_date) as latest_extension",
  })))[0];
  const activeList = {
    source: {
      id: "dcas-active-civil-service-list",
      name: "Civil Service List (Active)",
      dataset_id: ACTIVE_LIST_ID,
      url: `https://data.cityofnewyork.us/resource/${ACTIVE_LIST_ID}.json`,
      fetched_at: fetchedAt,
      refresh_cadence: "Daily",
      stale_after_days: 3,
      privacy: "Only aggregate counts are retained; candidate records and names are not copied.",
    },
    summary: activeSummary,
  };

  const listAggregates = await fetchCivilServiceListAggregates({ fetchedAt });

  const cityCandidates = (await fetchJson(sodaUrl(CITY_RECORD_ID, {
    "$select": "count(*) as candidate_rows",
    "$where": "upper(short_title) like '%EXAM%' OR upper(additional_description_1) like '%NOTICE OF EXAMINATION%' OR upper(other_info_1) like '%NOTICE OF EXAMINATION%'",
  })))[0];
  const cityRecord = {
    source: {
      id: "city-record-exam-check",
      name: "City Record Online exam-announcement check",
      dataset_id: CITY_RECORD_ID,
      url: `https://data.cityofnewyork.us/resource/${CITY_RECORD_ID}.json`,
      landing_page: `https://data.cityofnewyork.us/d/${CITY_RECORD_ID}`,
      fetched_at: fetchedAt,
      refresh_cadence: "Daily",
      stale_after_days: 3,
      role: "Negative control: keyword candidates are reviewed so unrelated contracts and uses of “examination” are not presented as civil-service exam announcements.",
    },
    summary: {
      candidate_rows: cityCandidates.candidate_rows,
      accepted_exam_announcements: 0,
      finding: "The City Record dataset does not expose DCAS Notices of Examination as a notice section. DCAS schedule pages and NOEs are the authoritative application sources.",
    },
  };

  const outcomes = {
    source: {
      id: OUTCOMES_ID,
      name: "DCAS Civil-Service Exam Outcomes (Annual Publication)",
      landing_page: "https://a860-gpp.nyc.gov/concern/nyc_government_publications/zk51vm65n",
      fetched_at: fetchedAt,
      data_publication_date: fetchedAt,
      refresh_cadence: "Annual publication with rolling corrections during each fiscal-year outcomes cycle.",
      stale_after_days: 365,
    },
    records: [],
  };

  await mkdir(SOURCE_DIR, { recursive: true });
  await Promise.all([
    writeFile(path.join(SOURCE_DIR, "annual_schedule.json"), stableJson(annual)),
    writeFile(path.join(SOURCE_DIR, "active_list_summary.json"), stableJson(activeList)),
    writeFile(path.join(SOURCE_DIR, LIST_AGGREGATES_FILE), stableJson(listAggregates)),
    writeFile(path.join(SOURCE_DIR, "city_record_check.json"), stableJson(cityRecord)),
  ]);
  if (!(await readJsonOptional("dcas_exam_outcomes.json"))) {
    await writeFile(path.join(SOURCE_DIR, "dcas_exam_outcomes.json"), stableJson(outcomes));
  }
  console.log(
    `refreshed exam sources (schedule ${annual.source.data_current_as_of}; `
    + `list ${listAggregates.summary.distinct_exams} exams / as-of ${listAggregates.summary.latest_established})`,
  );
}

async function refreshAnnualScheduleHistory(changedAt = null) {
  const fetchedAt = new Date().toISOString().slice(0, 10);
  const allRows = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await fetchJson(sodaUrl(ANNUAL_ID, {
      "$select": "exam_number,title_code,exam_title,application_period_start,application_period_end_date,open_competitive_promotion,data_current_as_of",
      "$order": "exam_number asc,data_current_as_of asc",
      "$limit": "1000",
      "$offset": String(offset),
    }));
    allRows.push(...rows);
    if (rows.length < 1000) break;
  }
  const records = canonicalHistoricalSchedule(allRows);
  const artifact = {
    source: {
      id: "dcas-annual-schedule-history",
      name: "Annual Examination Schedule of Each Fiscal Year — historical revisions",
      dataset_id: ANNUAL_ID,
      url: `https://data.cityofnewyork.us/resource/${ANNUAL_ID}.json`,
      landing_page: `https://data.cityofnewyork.us/d/${ANNUAL_ID}`,
      fetched_at: fetchedAt,
      verified_at: fetchedAt,
      publisher_changed_at: changedAt,
      refresh_cadence: "DCAS is asked every night whether the table changed, and the file is read again when it did.",
      stale_after_days: 95,
    },
    summary: {
      raw_rows: allRows.length,
      distinct_exams: records.length,
      exact_title_code_exams: records.filter((row) => row.title_code).length,
      canonical_rule: "Exact normalized exam_number; keep the latest data_current_as_of revision, then latest application close as deterministic tie-break. Preserve publisher-supplied title_code and exam_title only; do not infer them from title text.",
    },
    records,
  };
  await writeFile(path.join(SOURCE_DIR, ANNUAL_HISTORY_FILE), stableJson(artifact));
  console.log(`wrote site/data/exam_sources/${ANNUAL_HISTORY_FILE}`);
}

function validateSources(today, sources) {
  for (const source of sources) {
    if (source.freshness_required === false) continue;
    assertSourceFresh(source, today);
  }
}

async function writeDensifyReceipt(artifact) {
  const stats = artifact?.source_checks?.noe_fee_salary_densify;
  if (!stats) return null;
  const receipt = {
    schema_version: 1,
    source_contract_id: NOE_DENSIFY_ID,
    verified_at: new Date().toISOString().slice(0, 10),
    verified_at_utc: new Date().toISOString(),
    fee_salary_non_null_before: stats.fee_salary_non_null_before,
    fee_salary_non_null_after: stats.fee_salary_non_null_after,
    densify_records: stats.densify_records,
    densify_applied: stats.densify_applied,
    policy: {
      public_noe_path_only: true,
      annual_schedule_has_no_fee_columns: true,
      never_fabricate: true,
    },
    note: "Before = after open-competitive merge + retainNoeDetailFields; after = plus NOE body densify cache.",
  };
  await mkdir(DENSIFY_RECEIPT_DIR, { recursive: true });
  const outPath = path.join(DENSIFY_RECEIPT_DIR, "noe_fee_salary_densify_latest.json");
  await writeFile(outPath, stableJson(receipt));
  return outPath;
}

function staffingPredictionReceipt(artifact) {
  const program = artifact.list_establishment_prediction;
  return {
    schema_version: 1,
    source_contract_ids: ["annual-examination-schedule", "active-civil-service-list"],
    verified_at: artifact.generated_at,
    join: program.join,
    model: program.model,
    backtest: program.backtest,
    emitted_predictions: program.emitted_predictions,
    privacy: program.privacy,
    decision: program.backtest.scorecard.public_projection === "per_matter_projection"
      ? "Per-exam cityscroll.prediction.v0 timing assertions may render."
      : "The ship bar is not met; render the cohort statistic without a per-exam date.",
  };
}

async function writeStaffingPredictionReceipt(artifact) {
  const outPath = path.join(
    DENSIFY_RECEIPT_DIR,
    "staffing_list_establishment_prediction_latest.json",
  );
  await mkdir(DENSIFY_RECEIPT_DIR, { recursive: true });
  await writeFile(outPath, stableJson(staffingPredictionReceipt(artifact)));
  return outPath;
}

async function main() {
  const check = process.argv.includes("--check");
  if (process.argv.includes("--refresh")) await refreshSnapshots();
  if (process.argv.includes("--refresh-prediction-history")) await refreshAnnualScheduleHistory();
  const [annual, current, activeList, cityRecord, outcomes, listAggregates, eligibleListUtilization, annualHistory, listDepthClosed, noeDensify, noeDifferentiators, oasysMap, interestTaxonomy, priorArtifact] = await Promise.all([
    readJson("annual_schedule.json"),
    readJson("dcas_open_competitive.json"),
    readJson("active_list_summary.json"),
    readJson("city_record_check.json"),
    readJson("dcas_exam_outcomes.json"),
    readJsonOptional(LIST_AGGREGATES_FILE),
    readJsonOptional("eligible_list_utilization.json"),
    readJsonOptional(ANNUAL_HISTORY_FILE),
    readJsonOptional(LIST_DEPTH_CLOSED_FILE),
    readJsonOptional(NOE_DENSIFY_FILE),
    readJsonOptional(NOE_DIFF_FILE),
    readJsonOptional(OASY_MAP_FILE),
    readJson(INTEREST_TAXONOMY_FILE),
    (async () => {
      try {
        return JSON.parse(await readFile(OUTPUT, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    })(),
  ]);
  const todayArg = process.argv.find((arg) => arg.startsWith("--today="));
  const today = todayArg ? todayArg.slice("--today=".length) : new Date().toISOString().slice(0, 10);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(today), "--today must be an ISO calendar date (YYYY-MM-DD)");
  validateSources(today, [
    annual.source,
    { ...current.source, stale_after_days: current.source.stale_after_days ?? 35 },
    activeList.source,
    cityRecord.source,
    outcomes.source,
  ]);
  if (listAggregates?.source) {
    // Aggregates snapshot: fail closed if older than active-list freshness window.
    assertSourceFresh({
      ...listAggregates.source,
      stale_after_days: listAggregates.source.stale_after_days ?? activeList.source.stale_after_days ?? 3,
    }, today);
  }
  if (listDepthClosed?.source) {
    assertSourceFresh({
      ...listDepthClosed.source,
      stale_after_days: listDepthClosed.source.stale_after_days ?? annual.source.stale_after_days ?? 95,
    }, today);
  }
  // Densify cache is optional offline evidence — skip freshness hard-fail when absent or flagged.
  if (noeDensify?.source && noeDensify.source.freshness_required !== false) {
    assertSourceFresh({
      ...noeDensify.source,
      stale_after_days: noeDensify.source.stale_after_days ?? 45,
    }, today);
  }
  // OASys map is optional at build (offline CI may lack a fresh fetch); when present, apply
  // the same open-window freshness window as other daily exam sources.
  if (oasysMap?.source && oasysMap.source.freshness_required !== false) {
    assertSourceFresh({
      ...oasysMap.source,
      stale_after_days: oasysMap.source.stale_after_days ?? 3,
    }, today);
  }
  // What an exam kept from the build before decides the order of its fields. A second pass over the first
  // settles that, so a build is the same file its own check makes.
  const built = (prior) => buildArtifact({
    annual,
    current,
    activeList,
    cityRecord,
    outcomes,
    listAggregates,
    eligibleListUtilization,
    annualHistory,
    listDepthClosed,
    noeDensify,
    noeDifferentiators,
    oasysMap,
    interestTaxonomy,
    priorArtifact: prior,
    today,
  });
  const artifact = built(built(priorArtifact));
  const rendered = stableJson(artifact);
  // Serve-publish drift gate: fail closed when the committed (or just-built) artifact
  // ages past the refresh cadence, even if individual source snapshots were marked fresh
  // against a frozen --today= fixture clock.
  assertStaffingExamsServeGate(artifact, { today, now: today });
  if (check) {
    assert.equal(await readFile(OUTPUT, "utf8"), rendered, "data/staffing_exams.json is stale; rebuild it");
    const predictionReceiptPath = path.join(
      DENSIFY_RECEIPT_DIR,
      "staffing_list_establishment_prediction_latest.json",
    );
    assert.equal(
      await readFile(predictionReceiptPath, "utf8"),
      stableJson(staffingPredictionReceipt(artifact)),
      "staffing list-establishment prediction receipt is stale; rebuild it",
    );
    console.log("staffing exam artifact is current");
  } else {
    await writeFile(OUTPUT, rendered);
    const receiptPath = await writeDensifyReceipt(artifact);
    const predictionReceiptPath = await writeStaffingPredictionReceipt(artifact);
    const densify = artifact.source_checks?.noe_fee_salary_densify;
    console.log(`wrote ${path.relative(ROOT, OUTPUT)}`);
    if (densify) {
      console.log(
        `fee/salary non-null: ${densify.fee_salary_non_null_before.both}/${densify.fee_salary_non_null_before.total}`
        + ` → ${densify.fee_salary_non_null_after.both}/${densify.fee_salary_non_null_after.total}`
        + ` (applied ${densify.densify_applied})`,
      );
    }
    if (receiptPath) console.log(`wrote ${path.relative(ROOT, receiptPath)}`);
    console.log(`wrote ${path.relative(ROOT, predictionReceiptPath)}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
