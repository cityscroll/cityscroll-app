// Authority-scoped award context from the New York State Authorities Budget Office procurement
// reports. Pure: it reduces rows the collector (warehouse/scripts/abo_awards.mjs) already cached.
//
// This file is authority-scoped only. The engine measured a notice-to-award bridge over these
// reports at 1 of 50 with 50 percent precision and stopped it, so nothing here names a notice.

export const AUTHORITY_AWARD_CONTEXT_SCHEMA = "cityscroll.authority_award_context.v1";
export const AUTHORITY_AWARD_CONTEXT_MAX_BYTES = 524288;
export const RECENT_AWARDS_PER_FISCAL_YEAR = 25;
export const FISCAL_YEARS_PER_AUTHORITY = 2;

export const ABO_DATASETS = Object.freeze({
  "8w5p-k45m": Object.freeze({
    name: "Procurement Report for Local Authorities",
    source_contract_id: "abo-local-authorities",
    url: "https://data.ny.gov/d/8w5p-k45m",
  }),
  "d84c-dk28": Object.freeze({
    name: "Procurement Report for Local Development Corporations",
    source_contract_id: "abo-local-development-corporations",
    url: "https://data.ny.gov/d/d84c-dk28",
  }),
  "ehig-g5x3": Object.freeze({
    name: "Procurement Report for State Authorities",
    source_contract_id: "abo-state-authorities",
    url: "https://data.ny.gov/d/ehig-g5x3",
  }),
});

const BIDS_FIELD = "number_of_bids_or_proposals_received";
const MWBE_FIELD = "vendor_is_a_mwbe";

function printed(value) {
  const out = String(value ?? "").replace(/\s+/g, " ").trim();
  return out || null;
}

function day(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ""));
  return match ? match[1] : null;
}

// The State prints amounts as "$602,000.00" in two reports and as a number in the third.
export function parseReportedAmount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const normalized = String(value ?? "").replace(/[$,\s]/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  return Number(normalized);
}

function statedCount(value) {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  const text = String(value ?? "").trim();
  if (!/^\d+(\.0+)?$/.test(text)) return null;
  return Number(text);
}

function yesNo(value) {
  const text = String(value ?? "").trim().toUpperCase();
  if (text === "Y" || text === "YES") return true;
  if (text === "N" || text === "NO") return false;
  return null;
}

// Quartiles by linear interpolation between order statistics. Null when nothing is stated.
export function quartiles(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const at = (p) => {
    const position = (sorted.length - 1) * p;
    const low = Math.floor(position);
    const high = Math.ceil(position);
    return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
  };
  return { q1: at(0.25), median: at(0.5), q3: at(0.75) };
}

function cents(value) {
  return Math.round(value * 100) / 100;
}

function countsAsPrinted(rows, field) {
  const counts = new Map();
  for (const row of rows) {
    const value = printed(row[field]) ?? "(left blank)";
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

function recentAward(row) {
  return {
    vendor_name: printed(row.vendor_name),
    award_date: day(row.award_date),
    contract_amount: parseReportedAmount(row.contract_amount),
    award_process: printed(row.award_process),
    bids_received: statedCount(row[BIDS_FIELD]),
    procurement_description: printed(row.procurement_description),
  };
}

function fiscalYearBlock(rows, { datasetId, authorityName, retrievedAt, fiscalYearEnd, retrievedDay }) {
  const awards = rows.filter((row) => day(row.award_date));
  const undated = rows.filter((row) => !day(row.award_date));
  const amounts = awards.map((row) => parseReportedAmount(row.contract_amount)).filter((value) => value !== null);
  const bidsPublished = rows.some((row) => Object.hasOwn(row, BIDS_FIELD));
  const bids = awards.map((row) => statedCount(row[BIDS_FIELD])).filter((value) => value !== null);
  const bidStats = quartiles(bids);
  const mwbePublished = rows.some((row) => Object.hasOwn(row, MWBE_FIELD));
  const mwbe = awards.map((row) => yesNo(row[MWBE_FIELD])).filter((value) => value !== null);
  const yes = mwbe.filter(Boolean).length;
  const listed = awards
    .filter((row) => !retrievedDay || day(row.award_date) <= retrievedDay)
    .map(recentAward)
    .sort((a, b) => b.award_date.localeCompare(a.award_date)
      || String(a.vendor_name).localeCompare(String(b.vendor_name))
      || (b.contract_amount ?? -1) - (a.contract_amount ?? -1)
      || String(a.procurement_description).localeCompare(String(b.procurement_description)));
  return {
    fiscal_year_end_date: fiscalYearEnd,
    dataset_id: datasetId,
    authority_name: authorityName,
    retrieved_at: retrievedAt,
    report_rows: rows.length,
    awards: {
      count: awards.length,
      by_award_process: countsAsPrinted(awards, "award_process"),
      by_type_of_procurement: countsAsPrinted(awards, "type_of_procurement"),
    },
    rows_without_award_date: {
      count: undated.length,
      by_award_process: countsAsPrinted(undated, "award_process"),
    },
    contract_amount: {
      label: "Contract amounts reported to the State, not payments",
      total: cents(amounts.reduce((sum, value) => sum + value, 0)),
      awards_with_amount: amounts.length,
      awards_without_amount: awards.length - amounts.length,
    },
    bids_received: {
      column_published: bidsPublished,
      awards_stating: bids.length,
      awards_blank: awards.length - bids.length,
      q1: bidStats ? bidStats.q1 : null,
      median: bidStats ? bidStats.median : null,
      q3: bidStats ? bidStats.q3 : null,
    },
    vendor_is_a_mwbe: {
      column_published: mwbePublished,
      yes,
      awards_stating: mwbe.length,
      awards_blank: awards.length - mwbe.length,
      share_yes: mwbe.length ? Math.round((yes / mwbe.length) * 10000) / 10000 : null,
    },
    recent_awards_dated_after_retrieval: awards.length - listed.length,
    recent_awards: listed.slice(0, RECENT_AWARDS_PER_FISCAL_YEAR),
  };
}

function mappedAuthorities(registry) {
  const byKey = new Map();
  for (const [agencyName, entry] of Object.entries(registry || {})) {
    if (!entry || entry.kind !== "abo" || !ABO_DATASETS[entry.dataset]) continue;
    const key = `${entry.dataset}:${entry.authority}`;
    const mapped = byKey.get(key) || { dataset: entry.dataset, authority: entry.authority, agencyNames: [] };
    mapped.agencyNames.push(agencyName);
    byKey.set(key, mapped);
  }
  return byKey;
}

/**
 * @param {{sources: Array<{dataset: string, authority: string, retrieved_at: string, rows: object[]}>}} input
 *   One entry per collected dataset-and-authority pull, as the collector caches it.
 * @param {{registry: object, generatedAt: string}} options
 *   The award-source registry (City Record agency name -> State authority) and the build time.
 */
export function buildAuthorityAwardContext(input, { registry, generatedAt } = {}) {
  if (!generatedAt || !Number.isFinite(Date.parse(generatedAt))) throw new Error("generatedAt must be an ISO time");
  const mapped = mappedAuthorities(registry);
  if (!mapped.size) throw new Error("the award-source registry maps no State authority");
  const collected = new Map();
  for (const source of input?.sources || []) collected.set(`${source.dataset}:${source.authority}`, source);

  const authorities = [];
  const notInFile = [];
  for (const [key, entry] of mapped) {
    const source = collected.get(key);
    // Only rows the State printed under exactly this authority name in exactly this report.
    const rows = (source?.rows || []).filter((row) =>
      row && row.authority_name === entry.authority && day(row.fiscal_year_end_date));
    if (!rows.length) {
      notInFile.push({ dataset_id: entry.dataset, authority_name: entry.authority });
      continue;
    }
    if (!source.retrieved_at || !Number.isFinite(Date.parse(source.retrieved_at))) {
      throw new Error(`no retrieval time recorded for ${key}`);
    }
    const years = [...new Set(rows.map((row) => day(row.fiscal_year_end_date)))].sort().reverse();
    const fiscalYears = years.slice(0, FISCAL_YEARS_PER_AUTHORITY).map((fiscalYearEnd) => fiscalYearBlock(
      rows.filter((row) => day(row.fiscal_year_end_date) === fiscalYearEnd),
      {
        datasetId: entry.dataset,
        authorityName: entry.authority,
        retrievedAt: source.retrieved_at,
        fiscalYearEnd,
        retrievedDay: day(source.retrieved_at),
      },
    ));
    authorities.push({
      authority_name: entry.authority,
      dataset_id: entry.dataset,
      dataset_name: ABO_DATASETS[entry.dataset].name,
      dataset_url: ABO_DATASETS[entry.dataset].url,
      source_contract_id: ABO_DATASETS[entry.dataset].source_contract_id,
      city_record_agency_names: [...entry.agencyNames].sort((a, b) => a.localeCompare(b)),
      retrieved_at: source.retrieved_at,
      fiscal_year_end_date: fiscalYears[0].fiscal_year_end_date,
      fiscal_years_reported: years.length,
      fiscal_years: fiscalYears,
    });
  }
  authorities.sort((a, b) => a.authority_name.localeCompare(b.authority_name) || a.dataset_id.localeCompare(b.dataset_id));
  notInFile.sort((a, b) => a.authority_name.localeCompare(b.authority_name));
  const retrievals = authorities.map((row) => row.retrieved_at).sort();

  return {
    schema: AUTHORITY_AWARD_CONTEXT_SCHEMA,
    schema_version: 1,
    scope: "authority",
    generated_at: new Date(generatedAt).toISOString(),
    retrieved_at: retrievals.length ? retrievals[0] : null,
    note: "The State publishes these procurement reports once a year, after each authority's fiscal year closes, so the newest fiscal year here can be more than a year old. Read each block against its own fiscal year end date.",
    publisher: {
      name: "New York State Authorities Budget Office",
      posting_frequency: "Annually",
      datasets: Object.fromEntries(Object.entries(ABO_DATASETS).map(([id, dataset]) => [id, { ...dataset }])),
    },
    definitions: {
      authority: "One authority as the State prints its name in one report. Rows are grouped by that name only; no row is matched to a City Record listing.",
      city_record_agency_names: "The City Record agency name or names the engine's reviewed registry maps to this authority.",
      fiscal_year: "The authority's own fiscal year, by the fiscal year end date the State prints. Each authority carries the newest fiscal year reported and the one before it. A contract still open can be listed in more than one year's report.",
      report_rows: "Every row the State lists for the authority in that fiscal year's report.",
      award: "A report row that prints an award date. Rows without one are mostly purchases made without a contract; they are counted in rows_without_award_date and left out of every award figure.",
      contract_amount: "The sum of contract_amount over the awards that print one. These are contract amounts reported to the State, not payments.",
      by_award_process: "Awards counted by the award_process value exactly as printed.",
      by_type_of_procurement: "Awards counted by the type_of_procurement value exactly as printed.",
      bids_received: "Over awards that state number_of_bids_or_proposals_received: how many state it, and the median and quartiles (linear interpolation between ordered values). awards_blank is how many awards leave it blank; they are in no figure. column_published is false where the State's report for that kind of authority has no such column.",
      vendor_is_a_mwbe: "Awards where the State prints yes for vendor_is_a_mwbe, and their share of the awards that print yes or no. awards_blank is how many awards print neither. column_published is false where the report has no such column.",
      recent_awards: "The 25 awards with the newest award dates in that fiscal year's report, with the vendor name as printed. Awards dated after the retrieval day are counted in recent_awards_dated_after_retrieval and not listed.",
    },
    bounds: {
      max_bytes: AUTHORITY_AWARD_CONTEXT_MAX_BYTES,
      fiscal_years_per_authority: FISCAL_YEARS_PER_AUTHORITY,
      recent_awards_per_fiscal_year: RECENT_AWARDS_PER_FISCAL_YEAR,
    },
    population: {
      mapped_city_record_agency_names: [...mapped.values()].reduce((sum, entry) => sum + entry.agencyNames.length, 0),
      mapped_sources: mapped.size,
      authorities_in_this_file: authorities.length,
      mapped_sources_not_in_this_file: notInFile,
    },
    count: authorities.length,
    authorities,
  };
}
