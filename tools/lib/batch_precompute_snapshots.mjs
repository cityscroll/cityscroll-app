import { stampLandRegulatoryEffect } from "../../ontology/land_regulatory_effect.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachOpenNoticeCommodityCategories } from "./open_notice_commodity_category.mjs";
import { attachOpenNoticeParticipation } from "./open_notice_participation.mjs";
import { NOTICE_TEXT_FIELDS, attachOpenNoticeWorkSites } from "../../site/open_notice_work_site.mjs";
import { attachMoneyNoticeDisplay } from "../../site/procurement_title_normalizer.mjs";
import { buildMoneyOpenPostingFactsSnapshot } from "./money_open_posting_facts.mjs";

// Pure builders for daily resident snapshots. Publisher requests belong to the
// acquisition commands; browser filters read the resulting artifacts locally.

export const DATA_PAGE_DATASET = "dg92-zbpx";
export const LAND_DEFAULT_DATASET = "hgx4-8ukb";
export const CITY_RECORD_DATASET = "dg92-zbpx";
export const SODA_BASE = "https://data.cityofnewyork.us/resource";
export const ZAP_OUTCOMES_ENDPOINT = "https://api.cityscroll.org/zap-outcomes";
export const MONEY_AGENCIES_SNAPSHOT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../site/data/money_procurement_agencies.json",
);

export const DEFAULT_FETCH_RETRY_OPTIONS = Object.freeze({
  maxAttempts: 3,
  initialDelayMs: 250,
  maxDelayMs: 2_000,
  jitterRatio: 0.25,
});

function errorText(error) {
  const cause = error?.cause;
  return [
    error?.name,
    error?.message,
    error?.code,
    cause?.name,
    cause?.message,
    cause?.code,
  ].filter(Boolean).join(" ");
}

export function isRetryableFetchError(error) {
  if (Number.isInteger(error?.status) && error.status >= 500 && error.status <= 599) return true;
  const text = errorText(error);
  return (
    /fetch failed|connect timeout|socket hang up|connection reset|network error|timed out/i.test(text)
    || /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)\b/i.test(text)
  );
}

function retryDelayMs(attempt, { initialDelayMs, maxDelayMs, jitterRatio }, random) {
  const base = Math.min(maxDelayMs, initialDelayMs * (2 ** (attempt - 1)));
  return Math.round(base * (1 + (Math.max(0, Math.min(1, random())) * jitterRatio)));
}

function attachAcquisitionMetadata(rows, metadata) {
  Object.defineProperty(rows, "acquisition", {
    configurable: true,
    enumerable: false,
    value: Object.freeze(metadata),
  });
  return rows;
}

// List-card fields only for the committed snapshot. project_brief stays off the
// static artifact (publisher text is large and not required to paint the resident list).
export const LAND_DEFAULT_LIST_FIELDS = Object.freeze([
  "project_id",
  "project_name",
  "primary_applicant",
  "public_status",
  "project_status",
  "borough",
  "community_district",
  "actions",
  "mih_flag",
  "current_milestone",
  "current_milestone_date",
  "ulurp_numbers",
  "ulurp_non",
]);

export const LAND_DEFAULT_SELECT = [...LAND_DEFAULT_LIST_FIELDS, "project_brief"].join(",");
/** Full detail select for acquisition-time materialization. */
export const LAND_DEFAULT_DETAIL_SELECT = [...LAND_DEFAULT_LIST_FIELDS, "project_brief"].join(",");

export const LAND_DEFAULT_WHERE = "ulurp_non IN ('ULURP','ELURP') AND project_status='Active'";
export const LAND_DEFAULT_LIMIT = 40;

// Money default open RFP strip — list-card fields only on the committed snapshot so the
// public PR surface does not republish publisher contact emails/phones from City Record.
// Full detail fields are acquired only by precompute jobs that need them.
export const MONEY_DEFAULT_LIST_FIELDS = Object.freeze([
  "request_id",
  "start_date",
  "agency_name",
  "type_of_notice_description",
  "category_description",
  "short_title",
  "pin",
  "contract_amount",
  "vendor_name",
  "due_date",
  "selection_method_description",
]);
export const MONEY_DEFAULT_SELECT = MONEY_DEFAULT_LIST_FIELDS.join(",");
/** Full detail select for acquisition-time materialization (matches core SELECT). */
export const MONEY_DEFAULT_DETAIL_SELECT = [
  ...MONEY_DEFAULT_LIST_FIELDS,
  "address_to_request",
  "contact_name",
  "contact_phone",
  "email",
  "additional_description_1",
  "other_info_1",
].join(",");
export const MONEY_DEFAULT_LIMIT = 40;
// Full open-solicitation population. Sized from measurement (retained capture fixtures):
// 160 to 249 open rows on every bimonthly day from 2023-11-12 to 2026-11-12,
// 194 on 2026-11-12 at about 0.6 KiB per pretty-printed row. 500 rows is twice the
// observed maximum. A commodity category (or an explicit "not published" gap) on
// every row adds roughly 0.4 KiB. 768 KiB holds 500 rows when every row is matched.
export const MONEY_OPEN_SOLICITATIONS_SCHEMA = "cityscroll.money_open_solicitations.v1";
export const MONEY_OPEN_SOLICITATIONS_MAX_ROWS = 500;
export const MONEY_OPEN_SOLICITATIONS_MAX_BYTES = 768 * 1024;
export const MONEY_OPEN_SOLICITATION_REQUEST_ID = /^[0-9]{11}$/;
export const MONEY_AGENCIES_LIMIT = 600;
export const STAFFING_HIRES_LIMIT = 80;
export const STAFFING_HIRES_SELECT =
  "request_id,start_date,agency_name,short_title,additional_description_1";

export function yearAgoISO(now = new Date()) {
  const d = new Date(now.getTime() - 365 * 86400000);
  return d.toISOString().slice(0, 10);
}

export function dataPageQueries(now = new Date()) {
  const yearAgo = yearAgoISO(now);
  const clean =
    `type_of_notice_description='Award' AND contract_amount > 0 AND contract_amount < 10000000000 AND start_date >= '${yearAgo}T00:00:00'`;
  return {
    year_ago: yearAgo,
    charts: {
      sections: {
        $select: "section_name,count(request_id) AS n",
        $group: "section_name",
        $order: "n DESC",
      },
      volume: {
        $select: "date_trunc_ym(start_date) AS m,count(request_id) AS n",
        $where: `start_date >= '${yearAgo}T00:00:00'`,
        $group: "m",
        $order: "m ASC",
      },
      procmix: {
        $select: "type_of_notice_description AS t,count(request_id) AS n",
        $where: `section_name='Procurement' AND start_date >= '${yearAgo}T00:00:00'`,
        $group: "t",
        $order: "n DESC",
      },
      agencies: {
        $select: "agency_name,sum(contract_amount) AS total",
        $where: clean,
        $group: "agency_name",
        $order: "total DESC",
        $limit: "10",
      },
      vendors: {
        $select: "vendor_name,sum(contract_amount) AS total",
        $where: `${clean} AND vendor_name IS NOT NULL`,
        $group: "vendor_name",
        $order: "total DESC",
        $limit: "10",
      },
    },
  };
}

export function normalizeDataPageRows(chartId, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (chartId === "sections") {
    return list.filter((r) => r.section_name).map((r) => ({ section_name: r.section_name, n: Number(r.n) || 0 }));
  }
  if (chartId === "volume") {
    return list
      .filter((r) => r.m)
      .map((r) => ({ m: String(r.m).slice(0, 7), n: Number(r.n) || 0 }));
  }
  if (chartId === "procmix") {
    return list.filter((r) => r.t).map((r) => ({ t: r.t, n: Number(r.n) || 0 }));
  }
  if (chartId === "agencies") {
    return list
      .filter((r) => r.agency_name)
      .map((r) => ({ agency_name: r.agency_name, total: Number(r.total) || 0 }));
  }
  if (chartId === "vendors") {
    return list
      .filter((r) => r.vendor_name)
      .map((r) => ({ vendor_name: r.vendor_name, total: Number(r.total) || 0 }));
  }
  return list;
}

export function buildDataPageSnapshot(rawCharts, { now = new Date(), sourceRows = null } = {}) {
  const { year_ago, charts: queryMeta } = dataPageQueries(now);
  const charts = {};
  for (const id of Object.keys(queryMeta)) {
    charts[id] = normalizeDataPageRows(id, rawCharts?.[id] || []);
  }
  return {
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: now.toISOString(),
    year_ago,
    source: {
      name: "City Record Online",
      dataset: DATA_PAGE_DATASET,
      url: `https://data.cityofnewyork.us/d/${DATA_PAGE_DATASET}`,
    },
    query: queryMeta,
    charts,
    ...(sourceRows ? { _source_row_counts: sourceRows } : {}),
  };
}

export function landDefaultQuery() {
  return {
    $select: LAND_DEFAULT_SELECT,
    $where: LAND_DEFAULT_WHERE,
    $order: "current_milestone_date DESC",
    $limit: String(LAND_DEFAULT_LIMIT),
  };
}

export function isDefaultLandSearch({ status, boro, kw, communityDistrict, councilDistrict, located } = {}) {
  return (
    (status || "active") === "active" &&
    !boro &&
    !String(kw || "").trim() &&
    !communityDistrict &&
    !councilDistrict &&
    !located
  );
}

/** Calendar day for due_date floors (UTC date string YYYY-MM-DD). */
export function calendarDayISO(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function moneyDefaultOpenWhere(now = new Date()) {
  return `type_of_notice_description='Solicitation' AND due_date > '${calendarDayISO(now)}'`;
}

export function moneyDefaultOpenQuery(now = new Date()) {
  return {
    $select: MONEY_DEFAULT_SELECT,
    $where: moneyDefaultOpenWhere(now),
    $order: "due_date ASC",
    $limit: String(MONEY_DEFAULT_LIMIT),
  };
}

/** One page, one row past the bound so an over-bound population is detected, not hidden. */
export function moneyOpenSolicitationsQuery(now = new Date(), { maxRows = MONEY_OPEN_SOLICITATIONS_MAX_ROWS } = {}) {
  return {
    $select: MONEY_DEFAULT_SELECT,
    $where: moneyDefaultOpenWhere(now),
    $order: "due_date ASC, request_id ASC",
    $limit: String(maxRows + 1),
  };
}

/**
 * The free-text fields of the same open population, in the same order and with the same predicate as
 * `moneyOpenSolicitationsQuery`, so a notice and its text line up by request_id. The text is read to
 * find the work site and is never published; only the quoted sentence of a resolved site is.
 */
export function moneyOpenSolicitationTextQuery(now = new Date(), { maxRows = MONEY_OPEN_SOLICITATIONS_MAX_ROWS } = {}) {
  return {
    $select: ["request_id", ...NOTICE_TEXT_FIELDS].join(","),
    $where: moneyDefaultOpenWhere(now),
    $order: "due_date ASC, request_id ASC",
    $limit: String(maxRows + 1),
  };
}

export function moneyOpenSolicitationsCountQuery(now = new Date()) {
  return { $select: "count(*) AS n", $where: moneyDefaultOpenWhere(now) };
}

export function moneyAgenciesQuery() {
  return {
    $select: "agency_name",
    $where: "section_name='Procurement' AND agency_name IS NOT NULL",
    $group: "agency_name",
    $order: "agency_name",
    $limit: String(MONEY_AGENCIES_LIMIT),
  };
}

export function staffingHiresQuery() {
  return {
    $select: STAFFING_HIRES_SELECT,
    $where: "section_name='Changes in Personnel' AND short_title='APPOINTED'",
    $order: "start_date DESC, request_id DESC",
    $limit: String(STAFFING_HIRES_LIMIT),
  };
}

/**
 * Default Money tab: open solicitations, no agency/keyword/method/closing-week/NL filters,
 * default due_date sort. Resident filters execute over the bounded artifact.
 */
export function isDefaultMoneySearch({
  mode,
  agency,
  kw,
  methodSel,
  closingWeek,
  minAmount,
  sort,
  nlResolved,
} = {}) {
  const nl = nlResolved && typeof nlResolved === "object" ? nlResolved : {};
  const hasNl =
    Boolean(nl.category) ||
    nl.maxAmount != null ||
    nl.months != null ||
    Boolean(nl.excludeSpecial);
  return (
    (mode || "open") === "open" &&
    !agency &&
    !String(kw || "").trim() &&
    !methodSel &&
    !closingWeek &&
    !minAmount &&
    !hasNl &&
    // Default control value is "deadline" (soonest due_date ASC).
    (!sort || sort === "deadline" || sort === "due" || sort === "due_date" || sort === "")
  );
}

/** Drop snapshot rows whose due_date is no longer after today (stale build-day floor). */
export function filterStillOpenNotices(rows, now = new Date()) {
  const floor = calendarDayISO(now);
  return (Array.isArray(rows) ? rows : []).filter((r) => {
    const due = String(r?.due_date || "").slice(0, 10);
    return due && due > floor;
  });
}

export function projectToMoneyRow(row) {
  if (!row || typeof row !== "object") return row;
  const out = {};
  for (const key of MONEY_DEFAULT_LIST_FIELDS) {
    if (row[key] !== undefined) out[key] = row[key];
  }
  return attachMoneyNoticeDisplay(out);
}

export function buildMoneyDefaultOpenSnapshot(rows, { now = new Date() } = {}) {
  const list = Array.isArray(rows)
    ? rows.slice(0, MONEY_DEFAULT_LIMIT).map(projectToMoneyRow)
    : [];
  return {
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: now.toISOString(),
    open_as_of: calendarDayISO(now),
    source: {
      name: "City Record Online",
      dataset: CITY_RECORD_DATASET,
      url: `https://data.cityofnewyork.us/d/${CITY_RECORD_DATASET}`,
    },
    query: {
      ...moneyDefaultOpenQuery(now),
      note: "Default Money tab acquisition: open solicitations, all agencies, no keyword/method. Resident reads filter the committed snapshot.",
    },
    count: list.length,
    notices: list,
  };
}

/**
 * Every open solicitation, not only the soonest-due first-paint strip. Same publisher
 * predicate and list-card fields as money_default_open (no contact fields), one bounded
 * page ordered due_date then request_id, and the publisher's own count for the same
 * predicate. The projection states its count against that source count; a short, capped
 * or partly invalid pull is published as incomplete with its reasons, never as complete.
 *
 * With `postingFacts: true` the build also attaches the optional shared open-posting
 * facts projection (tools/lib/money_open_posting_facts.mjs) under a non-enumerable
 * `posting_facts` property. Shadow only: serializers and the byte bound see the same
 * published v1 payload either way, and the default build attaches nothing.
 */
export function buildMoneyOpenSolicitationsSnapshot(
  { rows, sourceCount, commodity = null, workSite = null } = {},
  { now = new Date(), maxRows = MONEY_OPEN_SOLICITATIONS_MAX_ROWS, maxBytes = MONEY_OPEN_SOLICITATIONS_MAX_BYTES, postingFacts = false } = {},
) {
  if (!Array.isArray(rows)) throw new Error("money open solicitations: rows must be an array");
  const count = Number(sourceCount);
  if (!Number.isInteger(count) || count < 0) {
    throw new Error("money open solicitations: publisher count is missing or not a whole number");
  }
  const reasons = [];
  const seen = new Set();
  let rejected = 0;
  const notices = [];
  for (const row of rows) {
    const id = typeof row?.request_id === "string" ? row.request_id.trim() : "";
    if (!MONEY_OPEN_SOLICITATION_REQUEST_ID.test(id) || seen.has(id)) {
      rejected += 1;
      continue;
    }
    seen.add(id);
    notices.push(projectToMoneyRow(row));
  }
  if (rejected) reasons.push("invalid_rows");
  if (notices.length > maxRows) {
    notices.length = maxRows;
    reasons.push("row_cap");
  }
  if (!reasons.includes("row_cap") && rows.length !== count) reasons.push("count_mismatch");
  const pins = new Set(notices.map((row) => row.pin).filter((pin) => typeof pin === "string" && pin));
  let published = notices;
  let commodityCategoryCoverage = null;
  if (commodity) {
    const attached = attachOpenNoticeCommodityCategories(notices, {
      rfxRows: commodity.rfxRows,
      unavailableReason: commodity.unavailable || null,
      asOf: commodity.asOf || calendarDayISO(now),
      observedAt: commodity.observedAt || null,
      read: commodity.read || null,
    });
    published = attached.notices;
    commodityCategoryCoverage = attached.coverage;
  }
  let workSiteCoverage = null;
  const textUnavailable = workSite?.textUnavailable || workSite?.unavailable || null;
  if (workSite) {
    const attached = attachOpenNoticeWorkSites(published, {
      textRows: workSite.textRows,
      unavailableReason: textUnavailable,
      asOf: calendarDayISO(now),
      observedAt: workSite.observedAt || null,
      geocode: workSite.geocode,
      layerData: workSite.layerData,
      sourceUrl: workSite.sourceUrl || `https://data.cityofnewyork.us/d/${CITY_RECORD_DATASET}`,
      resolverSources: workSite.resolverSources || null,
    });
    published = attached.notices;
    workSiteCoverage = attached.coverage;
  }
  // The participation facts read the same notice text as the work site, joined by request_id
  // before the text is dropped. Additive to the v1 envelope: a separately versioned header
  // block and one row field, so a reader of the existing fields is unaffected.
  let participation = null;
  if (workSite) {
    const attached = attachOpenNoticeParticipation(published, {
      textRows: workSite.textRows,
      unavailableReason: textUnavailable,
      asOf: calendarDayISO(now),
      observedAt: workSite.observedAt || null,
      sourceUrl: workSite.sourceUrl || `https://data.cityofnewyork.us/d/${CITY_RECORD_DATASET}`,
    });
    published = attached.notices;
    participation = attached.participation;
  }
  const payload = {
    schema: MONEY_OPEN_SOLICITATIONS_SCHEMA,
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: now.toISOString(),
    open_as_of: calendarDayISO(now),
    source: {
      name: "City Record Online",
      dataset: CITY_RECORD_DATASET,
      url: `https://data.cityofnewyork.us/d/${CITY_RECORD_DATASET}`,
    },
    query: {
      ...moneyOpenSolicitationsQuery(now, { maxRows }),
      note: "Every open solicitation (same predicate as money_default_open, without its 40-row strip limit). Contact fields stay on the notice detail read.",
    },
    bounds: { max_rows: maxRows, max_bytes: maxBytes },
    population: {
      state: reasons.length ? "incomplete" : "complete",
      reasons,
      source_count: count,
      published_count: notices.length,
      rejected_rows: rejected,
      distinct_pins: pins.size,
      rows_without_pin: notices.filter((row) => !row.pin).length,
    },
    count: published.length,
    notices: published,
    ...(commodityCategoryCoverage ? { commodity_category_coverage: commodityCategoryCoverage } : {}),
    ...(workSiteCoverage ? { work_site_coverage: workSiteCoverage } : {}),
    ...(participation ? { participation } : {}),
  };
  const bytes = Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`);
  if (bytes > maxBytes) {
    throw new Error(`money open solicitations: ${bytes} bytes exceeds the ${maxBytes}-byte bound; last good artifact retained`);
  }
  if (postingFacts) {
    Object.defineProperty(payload, "posting_facts", {
      enumerable: false,
      configurable: true,
      value: buildMoneyOpenPostingFactsSnapshot(payload),
    });
  }
  return payload;
}

export function buildMoneyAgenciesSnapshot(rows, { now = new Date(), acquisition = rows?.acquisition } = {}) {
  const agencies = (Array.isArray(rows) ? rows : [])
    .map((r) => (typeof r === "string" ? r : r?.agency_name))
    .filter((name) => typeof name === "string" && name.trim())
    .map((name) => name.trim());
  // Stable unique order (SODA already groups; re-sort for determinism).
  const unique = [...new Set(agencies)].sort((a, b) => a.localeCompare(b));
  return {
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: now.toISOString(),
    metadata: {
      source_vintage: acquisition?.source_vintage || now.toISOString(),
      fetched_at: acquisition?.fetched_at || now.toISOString(),
      stale: Boolean(acquisition?.fallback_reason),
      fallback_reason: acquisition?.fallback_reason || null,
    },
    source: {
      name: "City Record Online",
      dataset: CITY_RECORD_DATASET,
      url: `https://data.cityofnewyork.us/d/${CITY_RECORD_DATASET}`,
    },
    query: {
      ...moneyAgenciesQuery(),
      note: "Procurement agency dropdown materialized for resident reads.",
    },
    count: unique.length,
    agencies: unique,
  };
}

export function buildStaffingHiresSnapshot(rows, { now = new Date() } = {}) {
  const notices = (Array.isArray(rows) ? rows : []).slice(0, STAFFING_HIRES_LIMIT).map((row) => {
    if (!row || typeof row !== "object") return row;
    const out = {};
    for (const key of STAFFING_HIRES_SELECT.split(",")) {
      if (row[key] !== undefined) out[key] = row[key];
    }
    return out;
  });
  return {
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: now.toISOString(),
    source: {
      name: "City Record Online — Changes in Personnel (APPOINTED)",
      dataset: CITY_RECORD_DATASET,
      url: `https://data.cityofnewyork.us/d/${CITY_RECORD_DATASET}`,
    },
    query: {
      ...staffingHiresQuery(),
      note: "Staffing appointments materialized for resident keyword and agency filtering.",
    },
    count: notices.length,
    notices,
  };
}

export function projectToLandListRow(project) {
  if (!project || typeof project !== "object") return project;
  const stamped = stampLandRegulatoryEffect(project);
  const row = {};
  for (const key of LAND_DEFAULT_LIST_FIELDS) {
    if (project[key] !== undefined) row[key] = project[key];
  }
  row.regulatory_effect = stamped.regulatory_effect;
  row.regulatory_effect_confidence = stamped.regulatory_effect_confidence;
  row.regulatory_effect_basis = stamped.regulatory_effect_basis;
  return row;
}

const ZAP_OUTCOME_SNAPSHOT_FIELDS = Object.freeze([
  "project_id",
  "public_status",
  "portal_url",
  "join",
  "filled",
  // Every ZAP API action object (not just approved ones) — the batch
  // authority materializer needs the exact per-action identifier even for
  // an active, not-yet-decided project.
  "actions",
  "approved_actions",
  "dispositions",
  "documents",
  "n_documents",
  "spine",
  "milestones",
  "statutory_clock",
  "freshness",
  "source_observations",
  "stage_observation",
  "generated_at",
]);

/** Light fields kept on the first-paint Land List snapshot (byte budget). */
export const ZAP_OUTCOME_LIST_SNAPSHOT_FIELDS = Object.freeze([
  "project_id",
  "public_status",
  "portal_url",
  "join",
  "filled",
  "stage_observation",
  "generated_at",
  "open_data",
  "snapshot_state",
]);

/**
 * Heavy outcome fields published once in land_outcomes_seed.json so the list
 * snapshot stays inside its fixed byte budget while authority summaries and
 * detail surfaces can still merge the rich evidence back.
 */
export const ZAP_OUTCOME_SEED_FIELDS = Object.freeze([
  "spine",
  "milestones",
  "statutory_clock",
  "source_observations",
  "actions",
  "approved_actions",
  "dispositions",
  "documents",
  "n_documents",
  "freshness",
]);

export const LAND_OUTCOMES_SEED_SCHEMA = "cityscroll.land_outcomes_seed.v1";

const ZAP_OUTCOME_OPEN_DATA_SNAPSHOT_FIELDS = Object.freeze([
  "project_id",
  "public_status",
  "current_milestone",
  "current_milestone_date",
  "noticed_date",
  "actions",
  "ulurp_numbers",
  "ulurp_non",
  "source_observation",
  "lookup_path",
]);

/** Keep only fields consumed by the Land outcomes renderer and action rail. */
export function compactZapOutcomeRecord(record) {
  if (!record || typeof record !== "object") return null;
  const out = {};
  for (const key of ZAP_OUTCOME_SNAPSHOT_FIELDS) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  if (record.open_data && typeof record.open_data === "object") {
    out.open_data = {};
    for (const key of ZAP_OUTCOME_OPEN_DATA_SNAPSHOT_FIELDS) {
      if (record.open_data[key] !== undefined) out.open_data[key] = record.open_data[key];
    }
  }
  if (Array.isArray(out.approved_actions)) out.approved_actions = out.approved_actions.slice(0, 8);
  if (Array.isArray(out.dispositions)) out.dispositions = out.dispositions.slice(0, 6);
  if (Array.isArray(out.documents)) out.documents = out.documents.slice(0, 10);
  out.snapshot_state = record.filled || record.spine?.events?.length ? "present" : "absent";
  return out;
}

/** Split a compact outcome into list-snapshot and seed halves. */
export function partitionLandOutcomeForListSnapshot(record) {
  if (!record || typeof record !== "object") {
    return { listRecord: null, seedRecord: null };
  }
  const listRecord = {};
  const seedRecord = { project_id: record.project_id };
  for (const key of ZAP_OUTCOME_LIST_SNAPSHOT_FIELDS) {
    if (record[key] !== undefined) listRecord[key] = record[key];
  }
  let seeded = false;
  for (const key of ZAP_OUTCOME_SEED_FIELDS) {
    if (record[key] !== undefined) {
      seedRecord[key] = record[key];
      seeded = true;
    }
  }
  if (listRecord.snapshot_state == null) {
    listRecord.snapshot_state = record.snapshot_state
      || (record.filled || record.spine?.events?.length ? "present" : "absent");
  }
  return { listRecord, seedRecord: seeded ? seedRecord : null };
}

export function buildLandOutcomesSeed(
  outcomesByProject = {},
  { now = new Date(), projectIds = null } = {},
) {
  const ids = Array.isArray(projectIds)
    ? projectIds
    : Object.keys(outcomesByProject || {});
  const byProject = {};
  for (const rawId of ids) {
    const id = String(rawId || "").trim();
    if (!id) continue;
    const compact = compactZapOutcomeRecord(outcomesByProject[id]);
    if (!compact) continue;
    const { seedRecord } = partitionLandOutcomeForListSnapshot(compact);
    if (seedRecord) byProject[id] = seedRecord;
  }
  return {
    schema: LAND_OUTCOMES_SEED_SCHEMA,
    generated_at: now.toISOString(),
    count: Object.keys(byProject).length,
    by_project: byProject,
  };
}

export function buildLandDefaultSnapshot(
  projects,
  { now = new Date(), outcomesByProject = {} } = {},
) {
  const rows = Array.isArray(projects)
    ? projects.slice(0, LAND_DEFAULT_LIMIT).map(projectToLandListRow)
    : [];
  const byProject = {};
  let presentCount = 0;
  let absentCount = 0;
  let missingCount = 0;
  for (const row of rows) {
    const id = String(row?.project_id || "").trim();
    if (!id) continue;
    const outcome = compactZapOutcomeRecord(outcomesByProject[id]);
    if (outcome) {
      const { listRecord } = partitionLandOutcomeForListSnapshot(outcome);
      byProject[id] = listRecord;
      if (listRecord.snapshot_state === "present") presentCount += 1;
      else absentCount += 1;
    } else {
      byProject[id] = { project_id: id, snapshot_state: "unavailable" };
      missingCount += 1;
    }
  }
  return {
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: now.toISOString(),
    source: {
      name: "Zoning Application Portal projects (Open Data)",
      dataset: LAND_DEFAULT_DATASET,
      url: `https://data.cityofnewyork.us/d/${LAND_DEFAULT_DATASET}`,
    },
    query: {
      ...landDefaultQuery(),
      note: "Default Land tab: Active ULURP, all boroughs, no keyword/geo. The brief is reduced at build time to a cited regulatory-effect stamp. Rich outcome evidence ships in land_outcomes_seed.json so this list snapshot stays inside its fixed byte budget.",
    },
    count: rows.length,
    projects: rows,
    outcomes: {
      schema_version: 1,
      delivery_tier: "inline-at-build",
      source: {
        name: "CityScroll ZAP outcomes daily read model",
        endpoint: "https://api.cityscroll.org/zap-outcomes",
      },
      present_count: presentCount,
      absent_count: absentCount,
      missing_count: missingCount,
      by_project: byProject,
    },
  };
}

export function sodaUrl(dataset, params) {
  const qs = new URLSearchParams(params);
  return `${SODA_BASE}/${dataset}.json?${qs}`;
}

export async function fetchJson(fetchImpl, url, options = {}) {
  const retry = { ...DEFAULT_FETCH_RETRY_OPTIONS, ...(options.retry || {}) };
  const log = options.log || ((line) => console.error(line));
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random || Math.random;
  const maxAttempts = Math.max(1, Number(retry.maxAttempts) || DEFAULT_FETCH_RETRY_OPTIONS.maxAttempts);
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url);
      if (!response.ok) {
        const error = new Error(`fetch ${url} → HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const body = await response.json();
      if (!Array.isArray(body) && body && typeof body === "object" && body.error) {
        throw new Error(`SODA error: ${body.message || JSON.stringify(body)}`);
      }
      log(`[batch-precompute] fetch attempt ${attempt}/${maxAttempts} url=${url} outcome=success`);
      return body;
    } catch (error) {
      lastError = error;
      const retryable = isRetryableFetchError(error);
      log(
        `[batch-precompute] fetch attempt ${attempt}/${maxAttempts} url=${url} outcome=error retryable=${retryable} error=${errorText(error)}`,
      );
      if (!retryable || attempt >= maxAttempts) throw error;
      const delay = retryDelayMs(attempt, retry, random);
      log(`[batch-precompute] fetch retry ${attempt + 1}/${maxAttempts} url=${url} delay_ms=${delay}`);
      await sleep(delay);
    }
  }
  throw lastError;
}

export async function fetchDataPageCharts(fetchImpl = fetch, now = new Date()) {
  const { charts } = dataPageQueries(now);
  const entries = await Promise.all(
    Object.entries(charts).map(async ([id, params]) => {
      const rows = await fetchJson(fetchImpl, sodaUrl(DATA_PAGE_DATASET, params));
      return [id, rows];
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Prefer warehouse zap-projects (WH-05) only when DuckDB exists **and** the
 * export milestone frontier is fresh. A stale bulk CSV (measured May-26 Last-
 * Modified / April frontier while live SODA already carries June–July dates)
 * must fall through so first paint is not frozen on lag.
 */
export async function fetchLandDefaultProjects(fetchImpl = fetch, opts = {}) {
  const preferWarehouse = opts.preferWarehouse !== false;
  const now = opts.now || new Date();
  if (preferWarehouse) {
    try {
      const { catalogExists } = await import("../../warehouse/lib/catalog.mjs");
      if (catalogExists()) {
        const { exportLandDefaultFromWarehouse } = await import(
          "../../warehouse/lib/zap_lookup.mjs"
        );
        const {
          assessLandWarehouseFreshness,
          bulkReceiptMilestoneMax,
          readZapProjectsBulkReceipt,
        } = await import("../../warehouse/lib/zap_freshness.mjs");
        const rows = exportLandDefaultFromWarehouse({ limit: LAND_DEFAULT_LIMIT });
        if (Array.isArray(rows) && rows.length) {
          const receipt = readZapProjectsBulkReceipt();
          const assessment = assessLandWarehouseFreshness({
            rows,
            now,
            bulkMilestoneMax: bulkReceiptMilestoneMax(receipt),
          });
          if (assessment.fresh) {
            return rows.map((r) => ({
              ...r,
              lookup_path: "warehouse",
              warehouse_freshness: assessment,
            }));
          }
        }
      }
    } catch {
      // Fall through to live SODA (table missing, venv down, stale frontier, etc.).
    }
  }
  const rows = await fetchJson(fetchImpl, sodaUrl(LAND_DEFAULT_DATASET, landDefaultQuery()));
  if (!Array.isArray(rows)) throw new Error("land default SODA returned a non-array");
  return rows.map((r) => ({ ...r, lookup_path: r.lookup_path || "soda" }));
}

/**
 * Read the already-materialized Worker records for the bounded default Land list.
 * The daily Worker cron performs publisher fan-out; this build step only copies the
 * resulting read model into the static first-paint document.
 */
export async function fetchLandOutcomeSnapshots(
  projects,
  fetchImpl = fetch,
  { concurrency = 4 } = {},
) {
  const ids = [...new Set((projects || []).map((row) => String(row?.project_id || "").trim()).filter(Boolean))]
    .slice(0, LAND_DEFAULT_LIMIT);
  const byProject = {};
  let cursor = 0;
  const width = Math.max(1, Math.min(Number(concurrency) || 4, 8));
  async function worker() {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try {
        const response = await fetchImpl(`${ZAP_OUTCOMES_ENDPOINT}?id=${encodeURIComponent(id)}`, {
          headers: { Accept: "application/json" },
        });
        if (!response.ok) continue;
        const body = await response.json();
        if (body?.ok !== false && body?.record) byProject[id] = body.record;
      } catch {
        // A missing row becomes an explicit unavailable state in the snapshot.
      }
    }
  }
  await Promise.all(Array.from({ length: width }, () => worker()));
  return byProject;
}

export async function fetchMoneyDefaultOpen(fetchImpl = fetch, now = new Date()) {
  const rows = await fetchJson(fetchImpl, sodaUrl(CITY_RECORD_DATASET, moneyDefaultOpenQuery(now)));
  if (!Array.isArray(rows)) throw new Error("money default open SODA returned a non-array");
  return rows;
}

/**
 * Count first, then the bounded page, through the shared retrying fetch. A failed or
 * timed-out request throws: the caller keeps the last good artifact instead of writing
 * a short list.
 */
export async function fetchMoneyOpenSolicitations(fetchImpl = fetch, now = new Date(), options = {}) {
  const counted = await fetchJson(fetchImpl, sodaUrl(CITY_RECORD_DATASET, moneyOpenSolicitationsCountQuery(now)), options);
  const sourceCount = Number(Array.isArray(counted) ? counted[0]?.n : Number.NaN);
  if (!Number.isInteger(sourceCount) || sourceCount < 0) {
    throw new Error("money open solicitations count SODA returned no whole-number count");
  }
  const rows = await fetchJson(fetchImpl, sodaUrl(CITY_RECORD_DATASET, moneyOpenSolicitationsQuery(now, options)), options);
  if (!Array.isArray(rows)) throw new Error("money open solicitations SODA returned a non-array");
  return { rows, sourceCount };
}

/** The text of the open population, one bounded page. A failed read throws; the caller records it and keeps the notices. */
export async function fetchMoneyOpenSolicitationText(fetchImpl = fetch, now = new Date(), options = {}) {
  const rows = await fetchJson(fetchImpl, sodaUrl(CITY_RECORD_DATASET, moneyOpenSolicitationTextQuery(now, options)), options);
  if (!Array.isArray(rows)) throw new Error("money open solicitation text SODA returned a non-array");
  return rows;
}

export async function fetchMoneyAgencies(
  fetchImpl = fetch,
  {
    now = new Date(),
    snapshotPath = MONEY_AGENCIES_SNAPSHOT_PATH,
    retry,
    log,
    sleep,
    random,
  } = {},
) {
  const fetchedAt = now.toISOString();
  const url = sodaUrl(CITY_RECORD_DATASET, moneyAgenciesQuery());
  try {
    const rows = await fetchJson(fetchImpl, url, { retry, log, sleep, random });
    if (!Array.isArray(rows)) throw new Error("money agencies SODA returned a non-array");
    return attachAcquisitionMetadata(rows, {
      fetched_at: fetchedAt,
      source_vintage: fetchedAt,
      fallback_reason: null,
    });
  } catch (error) {
    let snapshot;
    try {
      snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    } catch {
      throw error;
    }
    const rows = Array.isArray(snapshot?.agencies)
      ? snapshot.agencies.map((agency_name) => ({ agency_name }))
      : null;
    if (!rows) throw error;
    const sourceVintage = snapshot?.metadata?.source_vintage || snapshot?.generated_at || null;
    if (!sourceVintage) throw error;
    const fallbackReason = `live fetch exhausted after ${retry?.maxAttempts || DEFAULT_FETCH_RETRY_OPTIONS.maxAttempts} attempts: ${errorText(error)}`;
    (log || ((line) => console.error(line)))(
      `[batch-precompute] money agencies fallback snapshot=${snapshotPath} source_vintage=${sourceVintage} fetched_at=${fetchedAt} reason=${fallbackReason}`,
    );
    return attachAcquisitionMetadata(rows, {
      fetched_at: fetchedAt,
      source_vintage: sourceVintage,
      fallback_reason: fallbackReason,
    });
  }
}

export async function fetchStaffingHires(fetchImpl = fetch) {
  const rows = await fetchJson(fetchImpl, sodaUrl(CITY_RECORD_DATASET, staffingHiresQuery()));
  if (!Array.isArray(rows)) throw new Error("staffing hires SODA returned a non-array");
  return rows;
}
