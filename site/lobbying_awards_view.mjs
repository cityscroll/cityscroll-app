// Server-rendered browse view of organizations with City Clerk lobbying
// filings, City Record award notices, and City Council expense funding.
//
// Filter and sort state live in the address bar so every copied link reopens
// the same view. CSV download uses the shared excelSafeCsv serializer over
// the exact filtered and sorted rows.

import exportWorkflows from "./export_workflows.js";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import {
  RELATIONSHIP_RELEASE_PATH,
  RELATIONSHIP_RELEASE_SCHEMA,
  lookupRelationship,
  sharedAddressHref,
} from "./nys_vendor_relationship.mjs";

const { excelSafeCsv } = exportWorkflows;

export const LOBBYING_AWARDS_ROUTE = "/browse/lobbying-awards/";
export const LOBBYING_AWARDS_MANIFEST_PATH = "/data/lobbying_awards_index/manifest.json";
export const LOBBYING_AWARDS_DATA_BASE = "/data/lobbying_awards_index/";
export const LOBBYING_AWARDS_DEFAULT_SOURCES = Object.freeze({
  lobbying: Object.freeze({
    name: "City Clerk lobbying reports",
    url: "https://data.cityofnewyork.us/d/fmf3-knd8",
    as_of: "",
  }),
  awards: Object.freeze({
    name: "City Record Online award notices",
    url: "https://data.cityofnewyork.us/d/dg92-zbpx",
    as_of: "",
  }),
  council_funding: Object.freeze({
    name: "City Council expense funding",
    url: "https://rnd.council.nyc.gov/expense_funding/",
    as_of: "",
  }),
});

export const LOBBYING_AWARDS_SORT_COLUMNS = Object.freeze([
  "organization",
  "compensation",
  "firms",
  "award_notices",
  "award_dollars",
  "council_funding",
  "state_compensation",
  "fundraising_reports",
  "formation_age",
]);

export const LOBBYING_AWARDS_SUBJECT_LABELS = Object.freeze({
  budget: "Budget",
  procurement: "Procurement",
  local_legislation: "Local legislation",
  real_property: "Real property",
  board_or_commission: "Board or commission",
  rule: "Rule",
  resolution: "Resolution",
  state_issue: "State issue",
  oversight_hearing: "Oversight hearing",
});

const DEFAULT_SORT = "award_notices";
const TEXT_SORT_COLUMNS = new Set(["organization", "firms"]);
const CURRENCY_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

const clean = (value, max = 160) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const compareText = (a, b) => {
  const left = String(a ?? "").toLowerCase();
  const right = String(b ?? "").toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
};

function formatCount(value) {
  const rounded = Math.round(Number(value) || 0);
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatMoney(value) {
  if (value == null || value === "" || !Number.isFinite(Number(value))) return "";
  return CURRENCY_FORMAT.format(Number(value));
}

function parseYearParam(value) {
  const text = clean(value, 10);
  return /^(?:19|20|21)\d{2}$/.test(text) ? text : "";
}

function defaultDirectionFor(sort) {
  return TEXT_SORT_COLUMNS.has(sort) ? "asc" : "desc";
}

/** Parse and normalize filter, sort, and export query parameters. */
export function parseLobbyingAwardsQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || ""));
  let fromYear = parseYearParam(params.get("from_year"));
  let toYear = parseYearParam(params.get("to_year"));
  if (fromYear && toYear && Number(fromYear) > Number(toYear)) {
    [fromYear, toYear] = [toYear, fromYear];
  }
  const category = clean(params.get("category"), 120);
  const rawAgency = clean(params.get("agency"), 120).toLowerCase();
  const agency = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawAgency) ? rawAgency : "";
  const rawSubject = clean(params.get("subject"), 80).toLowerCase();
  const subject = Object.hasOwn(LOBBYING_AWARDS_SUBJECT_LABELS, rawSubject) ? rawSubject : "";
  const rawSort = clean(params.get("sort"), 40).toLowerCase();
  const sort = LOBBYING_AWARDS_SORT_COLUMNS.includes(rawSort) ? rawSort : DEFAULT_SORT;
  const rawDir = clean(params.get("dir"), 10).toLowerCase();
  const dir = rawDir === "asc" || rawDir === "desc" ? rawDir : defaultDirectionFor(sort);
  const rawFormat = clean(params.get("format"), 10).toLowerCase();
  const format = rawFormat === "csv" ? "csv" : "";
  const rawShared = clean(params.get("shared_address"), 180).toUpperCase();
  const sharedAddress = rawShared.replace(/[^\w\s,.#/-]/g, "").trim();
  const newlyFormed = clean(params.get("newly_formed"), 4) === "1" ? "1" : "";
  return {
    from_year: fromYear,
    to_year: toYear,
    category,
    agency,
    subject,
    shared_address: sharedAddress,
    newly_formed: newlyFormed,
    sort,
    dir,
    format,
  };
}

/** Build a canonical relative URL preserving filter and sort state in the address bar. */
export function lobbyingAwardsHref(state, { set = {}, drop = [] } = {}) {
  const merged = { ...state, ...set };
  for (const key of drop) merged[key] = "";
  const normalized = parseLobbyingAwardsQuery(
    new URLSearchParams(
      Object.entries(merged)
        .filter(([, value]) => value != null && value !== "")
        .map(([key, value]) => [key, String(value)]),
    ),
  );
  const params = new URLSearchParams();
  if (normalized.from_year) params.set("from_year", normalized.from_year);
  if (normalized.to_year) params.set("to_year", normalized.to_year);
  if (normalized.category) params.set("category", normalized.category);
  if (normalized.agency) params.set("agency", normalized.agency);
  if (normalized.subject) params.set("subject", normalized.subject);
  if (normalized.shared_address) params.set("shared_address", normalized.shared_address);
  if (normalized.newly_formed) params.set("newly_formed", normalized.newly_formed);
  const isDefaultSort = normalized.sort === DEFAULT_SORT && normalized.dir === defaultDirectionFor(DEFAULT_SORT);
  if (!isDefaultSort) {
    params.set("sort", normalized.sort);
    params.set("dir", normalized.dir);
  }
  if (normalized.format) params.set("format", normalized.format);
  const query = params.toString();
  return `${LOBBYING_AWARDS_ROUTE}${query ? `?${query}` : ""}`;
}

function yearInRange(year, fromYear, toYear) {
  const num = Number(year);
  if (!Number.isInteger(num)) return false;
  if (fromYear && num < Number(fromYear)) return false;
  if (toYear && num > Number(toYear)) return false;
  return true;
}

function sumCompensation(row, fromYear, toYear) {
  const byYear = row?.compensation_by_year || {};
  let found = false;
  let cents = 0;
  for (const [year, dollars] of Object.entries(byYear)) {
    if ((fromYear || toYear) && !yearInRange(year, fromYear, toYear)) continue;
    if (dollars == null || !Number.isFinite(Number(dollars))) continue;
    found = true;
    cents += Math.round(Number(dollars) * 100);
  }
  return found ? Math.round(cents) / 100 : null;
}

function sumAwards(row, fromYear, toYear, category) {
  const awards = row?.awards || {};
  const hasYears = Boolean(fromYear || toYear);
  if (!hasYears && !category) {
    return {
      notices: Number(awards.notices) || 0,
      dollars: Number(awards.dollars) || 0,
    };
  }
  if (!hasYears && category) {
    const bucket = awards.by_category?.[category];
    return {
      notices: Number(bucket?.notices) || 0,
      dollars: Number(bucket?.dollars) || 0,
    };
  }
  let notices = 0;
  let cents = 0;
  if (category) {
    for (const [year, cats] of Object.entries(awards.by_year_category || {})) {
      if (!yearInRange(year, fromYear, toYear)) continue;
      const bucket = cats?.[category];
      if (!bucket) continue;
      notices += Number(bucket.notices) || 0;
      cents += Math.round((Number(bucket.dollars) || 0) * 100);
    }
  } else {
    for (const [year, bucket] of Object.entries(awards.by_year || {})) {
      if (!yearInRange(year, fromYear, toYear)) continue;
      notices += Number(bucket?.notices) || 0;
      cents += Math.round((Number(bucket?.dollars) || 0) * 100);
    }
  }
  return { notices, dollars: Math.round(cents) / 100 };
}

function sumCouncilFunding(row, fromYear, toYear) {
  const funding = row?.council_funding || {};
  if (!fromYear && !toYear) {
    return {
      awards: Number(funding.awards) || 0,
      dollars: Number(funding.dollars) || 0,
    };
  }
  let awards = 0;
  let cents = 0;
  for (const [fy, bucket] of Object.entries(funding.by_fiscal_year || {})) {
    if (!yearInRange(fy, fromYear, toYear)) continue;
    awards += Number(bucket?.awards) || 0;
    cents += Math.round((Number(bucket?.dollars) || 0) * 100);
  }
  return { awards, dollars: Math.round(cents) / 100 };
}

function rowMatchesAgency(row, agencyId) {
  if (!agencyId) return true;
  return (row.agencies || []).includes(agencyId)
    || (row.awards?.agencies || []).includes(agencyId)
    || (row.council_funding?.agencies || []).includes(agencyId);
}

function sortValue(row, column) {
  if (column === "organization") return row.display_name || "";
  if (column === "firms") return row.firms.join("; ");
  if (column === "compensation") return row.compensation ?? -1;
  if (column === "award_notices") return row.award_notices;
  if (column === "award_dollars") return row.award_dollars;
  if (column === "council_funding") return row.council_dollars;
  if (column === "state_compensation") return row.state_compensation ?? -1;
  if (column === "fundraising_reports") return row.fundraising_reports;
  if (column === "formation_age") return row.formation_age_days ?? -1;
  return row.award_notices;
}

function compareProjectedRows(left, right, sort, dir) {
  const factor = dir === "asc" ? 1 : -1;
  let primary = 0;
  if (TEXT_SORT_COLUMNS.has(sort)) {
    primary = compareText(sortValue(left, sort), sortValue(right, sort));
  } else {
    const a = Number(sortValue(left, sort));
    const b = Number(sortValue(right, sort));
    primary = a < b ? -1 : a > b ? 1 : 0;
    if (primary === 0 && sort === "council_funding") {
      primary = left.council_awards - right.council_awards;
    }
    if (primary === 0 && sort === "award_notices") {
      primary = left.award_dollars - right.award_dollars;
    }
  }
  if (primary !== 0) return primary * factor;
  return compareText(left.display_name, right.display_name) || compareText(left.org_key, right.org_key);
}

function resolvedSources(manifest) {
  const base = LOBBYING_AWARDS_DEFAULT_SOURCES;
  const src = manifest?.sources || {};
  const asOf = manifest?.as_of || {};
  return {
    lobbying: {
      name: src.lobbying?.name || base.lobbying.name,
      url: src.lobbying?.url || base.lobbying.url,
      as_of: src.lobbying?.as_of || asOf.lobbying || "",
    },
    awards: {
      name: src.awards?.name || base.awards.name,
      url: src.awards?.url || base.awards.url,
      as_of: src.awards?.as_of || asOf.awards || "",
    },
    council_funding: {
      name: src.council_funding?.name || base.council_funding.name,
      url: src.council_funding?.url || base.council_funding.url,
      as_of: src.council_funding?.as_of || asOf.council_funding || "",
    },
  };
}

function releaseSources(release) {
  if (!release || release.schema !== RELATIONSHIP_RELEASE_SCHEMA) return null;
  const src = release.sources || {};
  return {
    state_lobbying: {
      name: src.state_lobbying?.name || "NY State lobbyist bi-monthly reports",
      url: src.state_lobbying?.url || "https://data.ny.gov/d/t9kf-dqbc",
      as_of: src.state_lobbying?.as_of || "",
    },
    fundraising: {
      name: src.fundraising?.name || "NYC lobbyist fundraising and political consulting reports",
      url: src.fundraising?.url || "https://data.cityofnewyork.us/d/7arw-dbem",
      as_of: src.fundraising?.as_of || "",
    },
    corporate: {
      name: src.corporate?.name || "NY Department of State active corporations",
      url: src.corporate?.url || "https://data.ny.gov/d/n9v6-gdp6",
      as_of: src.corporate?.as_of || "",
    },
  };
}

/** Filter and sort organizations from the published index using query state. */
export function queryLobbyingAwards(indexDoc, stateInput) {
  const state = parseLobbyingAwardsQuery(
    stateInput instanceof URLSearchParams || typeof stateInput === "string"
      ? stateInput
      : new URLSearchParams(
        Object.entries(stateInput || {})
          .filter(([, value]) => value != null && value !== "")
          .map(([key, value]) => [key, String(value)]),
      ),
  );
  const manifest = indexDoc?.manifest || {};
  const sourceRows = Array.isArray(indexDoc?.rows) ? indexDoc.rows : [];
  const release = indexDoc?.relationship_release?.schema === RELATIONSHIP_RELEASE_SCHEMA
    ? indexDoc.relationship_release
    : null;
  const filtered = [];

  for (const row of sourceRows) {
    if (state.from_year || state.to_year) {
      const years = Array.isArray(row.report_years) ? row.report_years : [];
      if (!years.some((year) => yearInRange(year, state.from_year, state.to_year))) continue;
    }
    if (state.agency && !rowMatchesAgency(row, state.agency)) continue;
    if (state.subject && !(row.subjects || []).includes(state.subject)) continue;
    const awards = sumAwards(row, state.from_year, state.to_year, state.category);
    if (state.category && awards.notices <= 0) continue;
    const council = sumCouncilFunding(row, state.from_year, state.to_year);
    const compensation = sumCompensation(row, state.from_year, state.to_year);
    const stems = Array.isArray(row.vendor_stems) ? row.vendor_stems : [];
    const related = lookupRelationship(release, stems[0] || "") || lookupRelationship(release, row.org_key || "");
    if (state.newly_formed === "1" && related?.corporate?.newly_formed_at_award !== true) continue;
    if (state.shared_address && related?.shared_process_address !== state.shared_address) continue;
    filtered.push({
      org_key: row.org_key,
      display_name: row.display_name || row.org_key,
      industry: row.industry || "",
      firms: Array.isArray(row.firms) ? row.firms : [],
      agencies: Array.isArray(row.agencies) ? row.agencies : [],
      subjects: Array.isArray(row.subjects) ? row.subjects : [],
      vendor_stems: stems,
      vendor_href: stems.length ? `/vendors/${encodeURIComponent(stems[0])}/` : "",
      link_method: row.link_method || "",
      compensation,
      award_notices: awards.notices,
      award_dollars: awards.dollars,
      council_awards: council.awards,
      council_dollars: council.dollars,
      state_reports: related?.state_lobbying?.reports || 0,
      state_compensation: related?.state_lobbying?.compensation ?? null,
      municipal_procurement_reports: related?.state_lobbying?.municipal_procurement_reports || 0,
      fundraising_reports: related?.fundraising?.reports || 0,
      fundraising_raised: related?.fundraising?.total_raised ?? null,
      formation_date: related?.corporate?.formation_date || "",
      formation_age_days: related?.corporate?.days_before_award ?? null,
      newly_formed_at_award: related?.corporate?.newly_formed_at_award === true,
      no_location_address: related?.corporate?.no_location_address === true,
      dos_id: related?.corporate?.dos_id || "",
      shared_process_address: related?.shared_process_address || "",
      shared_process_cluster_size: related?.shared_process_cluster_size || 0,
    });
  }

  filtered.sort((left, right) => compareProjectedRows(left, right, state.sort, state.dir));

  let totalNotices = 0;
  let totalAwardCents = 0;
  let totalCouncilAwards = 0;
  let totalCouncilCents = 0;
  for (const row of filtered) {
    totalNotices += row.award_notices;
    totalAwardCents += Math.round(row.award_dollars * 100);
    totalCouncilAwards += row.council_awards;
    totalCouncilCents += Math.round(row.council_dollars * 100);
  }

  const options = manifest.facets || {};
  const agencies = Array.isArray(options.agencies) ? options.agencies : [];
  const selectedAgency = state.agency
    ? agencies.find((item) => item.id === state.agency) || { id: state.agency, name: state.agency }
    : null;

  return {
    state,
    sources: resolvedSources(manifest),
    relationship_sources: releaseSources(release),
    newly_formed_window_days: release?.newly_formed_window_days || 122,
    total_organizations: sourceRows.length,
    matched_organizations: filtered.length,
    totals: {
      award_notices: totalNotices,
      award_dollars: Math.round(totalAwardCents) / 100,
      council_awards: totalCouncilAwards,
      council_dollars: Math.round(totalCouncilCents) / 100,
    },
    excluded_award_outliers: Array.isArray(manifest.excluded_award_outliers)
      ? manifest.excluded_award_outliers
      : [],
    options: {
      report_years: Array.isArray(options.report_years) ? options.report_years : [],
      award_categories: Array.isArray(options.award_categories) ? options.award_categories : [],
      agencies,
      subjects: Array.isArray(options.subjects)
        ? options.subjects
        : Object.entries(LOBBYING_AWARDS_SUBJECT_LABELS).map(([key, label]) => ({ key, label })),
    },
    selected_agency: selectedAgency
      ? { id: selectedAgency.id, name: selectedAgency.name, href: `/agencies/${encodeURIComponent(selectedAgency.id)}/` }
      : null,
    rows: filtered,
  };
}

/** Serialize the exact filtered and sorted rows to Excel-safe CSV with source columns. */
export function renderLobbyingAwardsCsv(queryResult) {
  const { sources, rows } = queryResult;
  const columns = [
    { label: "Organization", value: (row) => row.display_name },
    { label: "Industry", value: (row) => row.industry },
    { label: "Reported lobbying compensation", value: (row) => (row.compensation == null ? "" : row.compensation) },
    { label: "Firms", value: (row) => row.firms.join("; ") },
    { label: "Award notices", value: (row) => row.award_notices },
    { label: "Award dollars", value: (row) => row.award_dollars },
    { label: "Council funding awards", value: (row) => row.council_awards },
    { label: "Council funding dollars", value: (row) => row.council_dollars },
    { label: "Link method", value: (row) => row.link_method },
    { label: "Lobbying source", value: () => sources.lobbying.name },
    { label: "Lobbying as of", value: () => sources.lobbying.as_of },
    { label: "Awards source", value: () => sources.awards.name },
    { label: "Awards as of", value: () => sources.awards.as_of },
    { label: "Council funding source", value: () => sources.council_funding.name },
    { label: "Council funding as of", value: () => sources.council_funding.as_of },
  ];
  const related = queryResult.relationship_sources;
  if (related) {
    columns.push(
      { label: "NY State lobbying reports", value: (row) => row.state_reports },
      { label: "NY State lobbying compensation", value: (row) => (row.state_compensation == null ? "" : row.state_compensation) },
      { label: "Municipal procurement reports", value: (row) => row.municipal_procurement_reports },
      { label: "Fundraising reports", value: (row) => row.fundraising_reports },
      { label: "Fundraising raised", value: (row) => (row.fundraising_raised == null ? "" : row.fundraising_raised) },
      { label: "Formation date", value: (row) => row.formation_date },
      { label: "Days from formation to award", value: (row) => (row.formation_age_days == null ? "" : row.formation_age_days) },
      { label: "Formed within 122 days of award", value: (row) => (row.newly_formed_at_award ? "yes" : "") },
      { label: "Department of State ID", value: (row) => row.dos_id },
      { label: "Shared service-of-process address", value: (row) => row.shared_process_address },
      { label: "Organizations at that address", value: (row) => row.shared_process_cluster_size || "" },
      { label: "NY State lobbying source", value: () => related.state_lobbying.name },
      { label: "NY State lobbying as of", value: () => related.state_lobbying.as_of },
      { label: "Fundraising source", value: () => related.fundraising.name },
      { label: "Fundraising as of", value: () => related.fundraising.as_of },
      { label: "Corporate registry source", value: () => related.corporate.name },
      { label: "Corporate registry as of", value: () => related.corporate.as_of },
    );
  }
  return excelSafeCsv(columns, rows);
}

/** Read the manifest and all part files through a caller-supplied static asset reader. */
export async function loadLobbyingAwardsIndex({ readAsset } = {}) {
  if (typeof readAsset !== "function") return { manifest: null, rows: [] };
  const manifestRes = await readAsset(LOBBYING_AWARDS_MANIFEST_PATH);
  if (!manifestRes?.ok) return { manifest: null, rows: [] };
  const manifest = await manifestRes.json();
  const rows = [];
  for (const part of manifest?.parts || []) {
    if (!part?.path) continue;
    const partRes = await readAsset(`${LOBBYING_AWARDS_DATA_BASE}${part.path}`);
    if (!partRes?.ok) continue;
    const body = await partRes.json();
    if (Array.isArray(body?.rows)) {
      for (const row of body.rows) rows.push(row);
    }
  }
  let relationship_release = null;
  const releaseRes = await readAsset(RELATIONSHIP_RELEASE_PATH);
  if (releaseRes?.ok) {
    const release = await releaseRes.json().catch(() => null);
    if (release?.schema === RELATIONSHIP_RELEASE_SCHEMA) relationship_release = release;
  }
  return { manifest, rows, relationship_release };
}

function renderSourcesHeader(queryResult) {
  const { sources, relationship_sources: related, excluded_award_outliers: outliers } = queryResult;
  const entries = [
    sources.lobbying,
    sources.awards,
    sources.council_funding,
    ...(related ? [related.state_lobbying, related.fundraising, related.corporate] : []),
  ].map((source) => {
    const link = officialSourceLink({
      href: source.url,
      label: source.name,
      className: "node-source-link",
      escape: esc,
    });
    const date = source.as_of ? ` (as of ${esc(source.as_of)})` : "";
    return `<li>${link}${date}</li>`;
  }).join("");
  const outlierNote = outliers.length
    ? `<p class="la-note">Award dollar totals exclude ${esc(formatCount(outliers.length))} ${outliers.length === 1 ? "notice" : "notices"} above $20,000,000,000 recorded as data-entry outliers.</p>`
    : "";
  return `<section class="la-sources" aria-labelledby="la-sources-heading">
    <h2 id="la-sources-heading" class="la-sources-heading">City sources</h2>
    <p class="la-note">A lobbying filing states that an organization reported lobbying a City target. Lobbying reports, City Record award notices, and City Council expense funding appear side by side with dates and links to each City source.${related ? " NY State lobbyist reports, NYC fundraising reports, Department of State formation dates, and exact shared service-of-process addresses are included when a verified match exists." : ""}</p>
    <ul class="la-sources-list">${entries}</ul>
    ${outlierNote}
  </section>`;
}

function renderSelectOptions(items, selected, placeholder) {
  const first = `<option value="">${esc(placeholder)}</option>`;
  const rest = items.map((item) => {
    const value = typeof item === "object" ? item.value : String(item);
    const label = typeof item === "object" ? item.label : String(item);
    const attr = value === selected ? " selected" : "";
    return `<option value="${esc(value)}"${attr}>${esc(label)}</option>`;
  }).join("");
  return first + rest;
}

function renderFilterForm(queryResult) {
  const { state, options, selected_agency: selectedAgency } = queryResult;
  const hasFilters = Boolean(state.from_year || state.to_year || state.category || state.agency || state.subject || state.shared_address || state.newly_formed);
  const yearOptions = options.report_years.map((year) => String(year));
  const agencyOptions = options.agencies.map((agency) => ({ value: agency.id, label: agency.name }));
  const subjectOptions = options.subjects.map((subject) => ({ value: subject.key, label: subject.label }));
  const agencyLink = selectedAgency
    ? `<p class="la-agency-link">Agency page: <a href="${esc(selectedAgency.href)}">${esc(selectedAgency.name)}</a></p>`
    : "";
  const clearLink = hasFilters
    ? `<a class="cap-button la-button-secondary" href="${esc(lobbyingAwardsHref(state, { drop: ["from_year", "to_year", "category", "agency", "subject", "shared_address", "newly_formed", "format"] }))}">Clear filters</a>`
    : "";

  return `<form class="cap-filter-bar la-filter-form" method="get" action="${LOBBYING_AWARDS_ROUTE}" role="search" aria-label="Filter lobbying and awards">
    ${state.sort !== DEFAULT_SORT || state.dir !== defaultDirectionFor(DEFAULT_SORT) ? `<input type="hidden" name="sort" value="${esc(state.sort)}"><input type="hidden" name="dir" value="${esc(state.dir)}">` : ""}
    <div class="la-filter-grid">
      <div class="cap-field">
        <label for="la-from-year">From report year</label>
        <select id="la-from-year" name="from_year">${renderSelectOptions(yearOptions, state.from_year, "Any year")}</select>
      </div>
      <div class="cap-field">
        <label for="la-to-year">To report year</label>
        <select id="la-to-year" name="to_year">${renderSelectOptions(yearOptions, state.to_year, "Any year")}</select>
      </div>
      <div class="cap-field">
        <label for="la-category">Award category</label>
        <select id="la-category" name="category">${renderSelectOptions(options.award_categories, state.category, "All categories")}</select>
      </div>
      <div class="cap-field">
        <label for="la-agency">Managing agency</label>
        <select id="la-agency" name="agency">${renderSelectOptions(agencyOptions, state.agency, "All agencies")}</select>
      </div>
      <div class="cap-field">
        <label for="la-subject">Subject</label>
        <select id="la-subject" name="subject">${renderSelectOptions(subjectOptions, state.subject, "All subjects")}</select>
      </div>
      <div class="cap-field">
        <label for="la-newly-formed">Formation at award</label>
        <select id="la-newly-formed" name="newly_formed">${renderSelectOptions([{ value: "1", label: "Formed within 122 days of the award" }], state.newly_formed, "Any formation date")}</select>
      </div>
      <div class="cap-field la-filter-actions">
        <button type="submit" class="cap-button">Apply filters</button>
        ${clearLink}
      </div>
    </div>
  </form>${agencyLink}${state.shared_address ? `<p class="la-agency-link">Service-of-process address: ${esc(state.shared_address)}</p>` : ""}`;
}

function renderSortHeader(state, column, label) {
  const active = state.sort === column;
  const nextDir = active ? (state.dir === "asc" ? "desc" : "asc") : defaultDirectionFor(column);
  const href = lobbyingAwardsHref(state, { set: { sort: column, dir: nextDir }, drop: ["format"] });
  const ariaSort = active ? (state.dir === "asc" ? "ascending" : "descending") : "none";
  const indicator = active ? (state.dir === "asc" ? " ↑" : " ↓") : "";
  return `<th scope="col" aria-sort="${ariaSort}"><a class="la-sort-link" href="${esc(href)}">${esc(label)}${indicator}</a></th>`;
}

function renderRow(row) {
  const orgCell = row.vendor_href
    ? `<a href="${esc(row.vendor_href)}">${esc(row.display_name)}</a>`
    : esc(row.display_name);
  const industry = row.industry ? `<div class="la-cell-sub">${esc(row.industry)}</div>` : "";
  const compCell = row.compensation != null ? esc(formatMoney(row.compensation)) : "";
  const firmsCell = row.firms.length ? esc(row.firms.join("; ")) : "";
  const noticesCell = esc(formatCount(row.award_notices));
  const awardDollarsCell = row.award_notices > 0 || row.award_dollars > 0 ? esc(formatMoney(row.award_dollars)) : "";
  const councilCount = row.council_awards > 0
    ? `${formatCount(row.council_awards)} ${row.council_awards === 1 ? "award" : "awards"}`
    : "";
  const councilAmount = row.council_awards > 0 || row.council_dollars > 0
    ? formatMoney(row.council_dollars)
    : "";
  const councilCell = councilCount
    ? `<span>${esc(councilCount)}</span>${councilAmount ? `<div class="la-cell-sub">${esc(councilAmount)}</div>` : ""}`
    : "";
  const stateCell = row.state_reports > 0
    ? `${esc(formatCount(row.state_reports))} ${row.state_reports === 1 ? "report" : "reports"}${row.state_compensation != null ? `<div class="la-cell-sub">${esc(formatMoney(row.state_compensation))}</div>` : ""}${row.municipal_procurement_reports > 0 ? `<div class="la-cell-sub">${esc(formatCount(row.municipal_procurement_reports))} municipal procurement</div>` : ""}`
    : "";
  const fundCell = row.fundraising_reports > 0
    ? `${esc(formatCount(row.fundraising_reports))} ${row.fundraising_reports === 1 ? "report" : "reports"}${row.fundraising_raised != null ? `<div class="la-cell-sub">${esc(formatMoney(row.fundraising_raised))} raised</div>` : ""}`
    : "";
  const ageCell = row.formation_age_days == null
    ? ""
    : `${esc(formatCount(row.formation_age_days))} days${row.newly_formed_at_award ? `<div class="la-cell-sub">Within 122 days of the award${row.no_location_address ? "; no location address published" : ""}</div>` : ""}`;
  const addressCell = row.shared_process_cluster_size >= 2
    ? `<a href="${esc(sharedAddressHref(row.shared_process_address))}">${esc(formatCount(row.shared_process_cluster_size))} organizations</a><div class="la-cell-sub">${esc(row.shared_process_address)}</div>`
    : "";

  return `<tr data-org-key="${esc(row.org_key)}">
    <td>${orgCell}${industry}</td>
    <td class="la-num">${compCell}</td>
    <td>${firmsCell}</td>
    <td class="la-num">${noticesCell}</td>
    <td class="la-num">${awardDollarsCell}</td>
    <td class="la-num">${councilCell}</td>
    <td class="la-num">${stateCell}</td>
    <td class="la-num">${fundCell}</td>
    <td class="la-num">${ageCell}</td>
    <td>${addressCell}</td>
  </tr>`;
}

function renderTable(queryResult) {
  if (!queryResult.rows.length) return "";
  const { state, rows } = queryResult;
  const headers = [
    renderSortHeader(state, "organization", "Organization"),
    renderSortHeader(state, "compensation", "Reported lobbying compensation"),
    renderSortHeader(state, "firms", "Firms"),
    renderSortHeader(state, "award_notices", "Award notices"),
    renderSortHeader(state, "award_dollars", "Award dollars"),
    renderSortHeader(state, "council_funding", "Council funding"),
    renderSortHeader(state, "state_compensation", "NY State lobbying"),
    renderSortHeader(state, "fundraising_reports", "Fundraising reports"),
    renderSortHeader(state, "formation_age", "Days from formation to award"),
    `<th scope="col">Shared service-of-process address</th>`,
  ].join("");
  const body = rows.map(renderRow).join("");
  return `<div class="la-table-wrap"><table class="la-table" data-lobbying-awards-table="1">
    <caption>Organizations with lobbying filings, City Record award notices, and City Council expense funding. NY State lobbying, fundraising, formation age, and shared service-of-process addresses appear when a verified record matches.</caption>
    <thead><tr>${headers}</tr></thead>
    <tbody>${body}</tbody>
  </table></div>`;
}

const PAGE_STYLE = `<style>
.la-sources{margin:0 0 1rem;padding:.85rem 1rem;background:var(--color-surface,#fff);border:1px solid var(--color-border,#dde1e7);border-radius:10px}
.la-sources-heading{margin:0 0 .35rem;font-size:1rem}
.la-sources-list{margin:.35rem 0 0;padding-left:1.25rem}
.la-note{margin:.35rem 0 0;color:var(--color-text-muted,#5b6470);font-size:.9rem}
.la-filter-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(11rem,1fr));gap:.65rem;width:100%;align-items:end}
.la-filter-grid select{width:100%;padding:.4rem .5rem;border:1px solid var(--color-border,#dde1e7);border-radius:6px;background:var(--color-surface,#fff);color:inherit}
.la-filter-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.la-agency-link{margin:.25rem 0 1rem;font-size:.95rem}
.la-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin:0 0 .85rem}
.la-summary{margin:0;font-size:.95rem;font-weight:600}
.la-summary-sub{font-weight:400;color:var(--color-text-muted,#5b6470)}
.la-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.la-button-secondary{background:var(--color-surface,#fff);color:var(--color-text,#12181f);border:1px solid var(--color-border,#dde1e7);text-decoration:none}
.la-table-wrap{overflow-x:auto;background:var(--color-surface,#fff);border:1px solid var(--color-border,#dde1e7);border-radius:10px}
.la-table{width:100%;border-collapse:collapse;font-size:.92rem}
.la-table caption{text-align:left;padding:.65rem .85rem;font-weight:600;border-bottom:1px solid var(--color-border,#dde1e7)}
.la-table th,.la-table td{text-align:left;padding:.55rem .75rem;border-bottom:1px solid var(--color-border,#dde1e7);vertical-align:top}
.la-table th{background:var(--color-canvas-subtle,#f2f4f7);font-weight:600}
.la-sort-link{color:inherit;text-decoration:none}
.la-sort-link:hover,.la-sort-link:focus-visible{text-decoration:underline}
.la-num{font-variant-numeric:tabular-nums;white-space:nowrap}
.la-cell-sub{font-size:.82rem;color:var(--color-text-muted,#5b6470);margin-top:.15rem}
</style>`;

const COPY_LINK_SCRIPT = `<script>
(() => {
  document.addEventListener("click", async (event) => {
    const btn = event.target.closest?.("[data-object-copy]");
    if (!btn) return;
    const target = btn.getAttribute("data-copy-url") || location.href;
    const orig = btn.textContent;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(target);
        copied = true;
      }
    } catch {}
    if (!copied) {
      let textarea = null;
      try {
        textarea = document.createElement("textarea");
        textarea.value = target;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.append(textarea);
        textarea.select();
        copied = document.execCommand("copy") === true;
      } catch {} finally {
        textarea?.remove();
      }
    }
    btn.setAttribute("aria-live", "polite");
    btn.textContent = copied ? "Copied" : "Copy failed";
    setTimeout(() => { btn.textContent = orig; }, 1500);
  });
})();
</script>`;

/** Render the full HTML document for one queried lobbying-and-awards view. */
export function renderLobbyingAwardsPage(queryResult, opts = {}) {
  const origin = String(opts.origin || "https://cityscroll.org").replace(/\/+$/, "");
  const currentHref = lobbyingAwardsHref(queryResult.state, { drop: ["format"] });
  const copyUrl = `${origin}${currentHref}`;
  const csvHref = lobbyingAwardsHref(queryResult.state, { set: { format: "csv" } });
  const count = queryResult.matched_organizations;
  const notices = queryResult.totals.award_notices;
  const awardDollars = formatMoney(queryResult.totals.award_dollars);
  const summary = `<p class="la-summary" role="status">${esc(formatCount(count))} ${count === 1 ? "organization" : "organizations"} · ${esc(formatCount(notices))} award ${notices === 1 ? "notice" : "notices"}${notices > 0 && awardDollars ? ` <span class="la-summary-sub">(${esc(awardDollars)})</span>` : ""}</p>`;
  const toolbar = `<div class="la-toolbar">
    ${summary}
    <div class="la-actions">
      <button type="button" class="cap-button" data-object-copy="1" data-copy-url="${esc(copyUrl)}">Copy link</button>
      <a class="cap-button la-button-secondary" href="${esc(csvHref)}" download="lobbying-awards.csv">Download CSV</a>
    </div>
  </div>`;

  const bodyHtml = `<div class="la-page" data-lobbying-awards-view="1">
    <header class="cap-header">
      <div>
        <h1>Lobbying filings, awards and Council funding</h1>
        <p class="cap-subtitle">Organizations that filed NYC lobbying reports alongside linked City Record award notices, City Council expense funding, NY State lobbyist reports, and NYC fundraising reports.</p>
      </div>
    </header>
    ${renderSourcesHeader(queryResult)}
    ${renderFilterForm(queryResult)}
    ${toolbar}
    ${renderTable(queryResult)}
  </div>${COPY_LINK_SCRIPT}`;

  return renderCapabilityPageShell({
    route: LOBBYING_AWARDS_ROUTE,
    title: "Lobbying filings, awards and Council funding",
    description: "Browse organizations with NYC lobbying filings, City Record award notices, and City Council expense funding.",
    activeNav: "browse",
    showHubTabs: false,
    canonicalHref: copyUrl,
    currentHref,
    fallbackBackHref: "/browse/",
    fallbackBackLabel: "Browse NYC public records",
    bodyHtml,
    extraHeadHtml: PAGE_STYLE,
    assetPrefix: opts.assetPrefix || "/",
  });
}
