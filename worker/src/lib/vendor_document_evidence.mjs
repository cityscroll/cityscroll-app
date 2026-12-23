// Optional evidence for the canonical vendor document. All reads are supplied
// by the Contracts adapter and resolve CityScroll-owned snapshots.
import { createHash } from "node:crypto";

import { entriesFor, openOrganizationIndex, ordinalForStem } from "../../../site/organization_search.mjs";
import { PAYMENT_ANALYTICAL_PROJECTION_URL } from "../../../site/analytical_payment_projection.mjs";
import { vendorStem } from "../../../site/vendor_stem.mjs";
import { normalizeDoingBusinessEntity } from "./doing_business_join.mjs";

export const VENDOR_EVIDENCE_SCHEMA = "cityscroll.vendor_evidence.v1";
export const LOBBYING_LINKS_PATH = "data/lobbying_filings/client_vendor_links.json";
export const LOBBYING_LINKS_SCHEMA = "cityscroll.lobbying_client_vendor_links.v1";
export const LOBBYING_SHARD_SCHEMA = "cityscroll.lobbying_filings_shard.v1";
export const LOBBYING_SOURCE_URL = "https://data.cityofnewyork.us/d/fmf3-knd8";
export const COUNCIL_FUNDING_SOURCE_URL = "https://rnd.council.nyc.gov/expense_funding/";
export const COUNCIL_FUNDING_VISIBLE_YEARS = 3;
const EXACT_VENDOR_STEM_METHOD = "vendor_stem_v1";
const BUSINESS_CONTRIBUTOR_CODES = new Set(["CORP", "LLC", "PART"]);
const SUBJECT_LABEL = Object.freeze({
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

function shardHex(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex").slice(0, 2);
}

export function lobbyingShardPath(orgKey) {
  return `data/lobbying_filings/shards/${shardHex(orgKey)}.json`;
}

export function councilFundingShardPath(stem) {
  return `data/council_expense_funding/org-${shardHex(stem)}.json`;
}

function exactName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").toUpperCase() : "";
}

function addCents(totals, key, cents) {
  totals.set(key, (totals.get(key) ?? 0) + cents);
}

export function vendorPayments(doc, stem, contractIds) {
  if (doc?.schema !== "cityscroll.analytics_payments.v1" || doc.fact !== "payment" || !Array.isArray(doc.rows)) return null;
  const byAgency = new Map();
  const byContract = new Map();
  const years = new Set();
  for (const row of doc.rows) {
    if (vendorStem(row?.payee_name) !== stem || !Number.isFinite(row.actual_payment_amount)) continue;
    const cents = Math.round(row.actual_payment_amount * 100);
    addCents(byAgency, row.agency || null, cents);
    if (Number.isInteger(row.fiscal_year)) years.add(row.fiscal_year);
    // Older aggregates may contain rows without a contract ID alongside the
    // single known ID. Only the newer explicit completeness fact licenses a total.
    if (row.contract_id_complete === true && row.contract_count === 1 && contractIds.has(row.contract_id)) {
      addCents(byContract, row.contract_id, cents);
    }
  }
  if (!byAgency.size) return null;
  return {
    as_of: doc.snapshot_date || null,
    fiscal_years: [...years].sort((a, b) => a - b),
    by_agency: [...byAgency].sort(([a], [b]) => String(a ?? "").localeCompare(String(b ?? "")))
      .map(([agency, cents]) => ({ agency, paid_amount: cents / 100 })),
    by_contract: [...byContract].sort(([a], [b]) => a.localeCompare(b))
      .map(([contract_id, cents]) => ({ contract_id, paid_amount: cents / 100 })),
  };
}

function doingBusiness(doc, stem) {
  if (doc?.dataset_id !== "72mk-a8z7" || !Array.isArray(doc.rows)) return null;
  const rows = doc.rows.filter((row) => vendorStem(row?.organization_name) === stem);
  if (rows.length !== 1) return null;
  const match = normalizeDoingBusinessEntity(rows[0]);
  if (!match || match.ownership_structure_code === "IND") return null;
  return {
    name: match.organization_name,
    start_date: match.doing_business_start_date,
    as_of: doc.materialized_at || null,
    source_url: `https://data.cityofnewyork.us/resource/72mk-a8z7.json?${new URLSearchParams({ organization_name: match.organization_name })}`,
  };
}

function campaignFinance(doc, stem, names) {
  if (doc?.source_contract !== "rjkp-yttg" || !doc.gate?.promoted || !Array.isArray(doc.business_donors)) return null;
  const exactNames = new Set(names.map(exactName));
  const candidates = doc.business_donors.filter((row) => vendorStem(row?.name) === stem);
  if (candidates.length !== 1) return null;
  const { name, contributor_code } = candidates[0];
  if (!exactNames.has(exactName(name)) || !BUSINESS_CONTRIBUTOR_CODES.has(contributor_code)) return null;
  return {
    name,
    as_of: doc.publisher_updated_at || doc.retrieved_at || null,
    source_url: `https://data.cityofnewyork.us/resource/rjkp-yttg.json?${new URLSearchParams({ name, c_code: contributor_code, officecd: "5", $where: "election >= '2021'" })}`,
  };
}

async function checkbookCategories(readFile, stem) {
  const opened = await openOrganizationIndex(readFile, { exactOnly: true });
  if (opened.status !== "ok") return [];
  const index = opened.index;
  const ordinal = ordinalForStem(index, stem);
  if (ordinal < 0) return [];
  const result = await entriesFor(index, [ordinal]);
  const entry = result.entries?.get(ordinal);
  if (entry?.stem !== stem || entry.name_withheld) return [];
  return [
    ...(entry.sources.checkbook_registered_contracts?.mwbe_categories || []),
    ...(entry.sources.checkbook_prime_vendor_contracts?.mwbe_categories || []),
  ];
}

function text(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function compensationCents(value) {
  const raw = text(value).replace(/[$,\s]/g, "");
  if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  return Math.round(Number(raw) * 100);
}

function dollars(cents) {
  return Math.round(cents) / 100;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function targetsOf(filing) {
  return [...(filing?.lobbyist_typed_targets || []), ...(filing?.periodic_typed_targets || [])];
}

function subjectsOf(filing) {
  return [...(filing?.lobbyist_subjects || []), ...(filing?.periodic_subjects || [])];
}

function lobbyingFromFilings(filings, links) {
  const years = new Map();
  const agencies = new Set();
  const subjects = new Set();
  let councilMembersNamed = false;
  for (const filing of filings) {
    for (const target of targetsOf(filing)) {
      if (target?.kind === "agency" && text(target.agency?.canonical_name)) agencies.add(text(target.agency.canonical_name));
      if (target?.kind === "council_member" && target.person) councilMembersNamed = true;
    }
    for (const subject of subjectsOf(filing)) {
      const label = SUBJECT_LABEL[subject?.key];
      if (label) subjects.add(label);
    }
    const year = text(filing?.report_year);
    if (!year) continue;
    const entry = years.get(year) || { year, cents: null, firms: new Set() };
    const cents = compensationCents(filing?.compensation_total);
    if (cents != null) entry.cents = (entry.cents ?? 0) + cents;
    const firm = text(filing?.lobbyist_name);
    if (firm) entry.firms.add(firm);
    years.set(year, entry);
  }
  const rows = [...years.values()].sort((left, right) => compareText(right.year, left.year));
  if (!rows.length) return null;
  const orderedYears = rows.map((row) => row.year).sort(compareText);
  const printed = [...new Set(links
    .filter((link) => link.method !== EXACT_VENDOR_STEM_METHOD || link.org_key !== link.vendor_stem)
    .map((link) => text(link.lobbying_client_name))
    .filter(Boolean))].sort(compareText);
  return {
    source_url: LOBBYING_SOURCE_URL,
    match_label: printed.length ? `matched by name: ${printed.join("; ")}` : null,
    first_year: orderedYears[0],
    last_year: orderedYears[orderedYears.length - 1],
    council_members_named: councilMembersNamed,
    agencies: [...agencies].sort(compareText),
    subjects: [...subjects].sort(compareText),
    years: rows.map((row) => ({
      year: row.year,
      compensation: row.cents == null ? null : dollars(row.cents),
      firms: [...row.firms].sort(compareText),
    })),
  };
}

async function lobbyingForVendor(readFile, stem) {
  const linksDoc = await readFile(LOBBYING_LINKS_PATH).catch(() => null);
  if (linksDoc?.schema !== LOBBYING_LINKS_SCHEMA || !Array.isArray(linksDoc.links)) return null;
  const links = linksDoc.links.filter((link) => link?.vendor_stem === stem && text(link.org_key));
  if (!links.length) return null;
  const filings = [];
  const seen = new Set();
  for (const orgKey of [...new Set(links.map((link) => link.org_key))].sort(compareText)) {
    const shard = await readFile(lobbyingShardPath(orgKey)).catch(() => null);
    const rows = shard?.schema === LOBBYING_SHARD_SCHEMA ? shard.organizations?.[orgKey] : null;
    if (!Array.isArray(rows) || seen.has(orgKey)) continue;
    seen.add(orgKey);
    filings.push(...rows);
  }
  return lobbyingFromFilings(filings, links);
}

function councilFundingForRows(rows) {
  const years = [...new Set(rows.map((row) => row.fiscal_year))].sort((left, right) => right - left);
  const visible = new Set(years.slice(0, COUNCIL_FUNDING_VISIBLE_YEARS));
  const older = rows.filter((row) => !visible.has(row.fiscal_year));
  const shown = years.filter((year) => visible.has(year)).map((year) => {
    const awards = rows.filter((row) => row.fiscal_year === year)
      .sort((left, right) => (left.source_row ?? 0) - (right.source_row ?? 0) || compareText(text(left.legal_name), text(right.legal_name)))
      .map((row) => ({
        fiscal_year: year,
        sponsor: text(row.council_member) || null,
        amount: typeof row.amount === "number" && Number.isFinite(row.amount) ? row.amount : null,
        agency: text(row.agency_name) || text(row.agency) || null,
        program: text(row.program_name) || null,
      }));
    const cents = awards.map((award) => award.amount).filter((amount) => amount != null).map((amount) => Math.round(amount * 100));
    return {
      fiscal_year: year,
      total: cents.length ? dollars(cents.reduce((sum, amount) => sum + amount, 0)) : null,
      awards,
    };
  });
  if (!shown.some((year) => year.awards.length)) return null;
  return {
    source_url: COUNCIL_FUNDING_SOURCE_URL,
    older_award_count: older.length,
    older_year_count: new Set(older.map((row) => row.fiscal_year)).size,
    years: shown,
  };
}

async function councilFundingForVendor(readFile, stem) {
  const rows = await readFile(councilFundingShardPath(stem)).catch(() => null);
  if (!Array.isArray(rows)) return null;
  const mine = rows.filter((row) => row?.org_key === stem && Number.isInteger(row.fiscal_year));
  return mine.length ? councilFundingForRows(mine) : null;
}

export async function readVendorPublicRecords(readFile, stem) {
  const [lobbying, councilFunding] = await Promise.all([
    lobbyingForVendor(readFile, stem),
    councilFundingForVendor(readFile, stem),
  ]);
  if (!lobbying && !councilFunding) return null;
  return { lobbying, council_funding: councilFunding };
}

export async function readVendorEvidence(readFile, stem, { contractIds, names, categories, publicRecords = false }) {
  const [payments, register, contributions, indexedCategories, records] = await Promise.all([
    readFile(PAYMENT_ANALYTICAL_PROJECTION_URL).then((doc) => vendorPayments(doc, stem, contractIds)).catch(() => null),
    readFile("data/doing_business_warehouse_lookup.json").then((doc) => doingBusiness(doc, stem)).catch(() => null),
    readFile("data/official_cfb_influence_lookup.json").then((doc) => campaignFinance(doc, stem, names)).catch(() => null),
    categories?.length ? [] : checkbookCategories(readFile, stem).catch(() => []),
    publicRecords ? readVendorPublicRecords(readFile, stem) : null,
  ]);
  return {
    schema: VENDOR_EVIDENCE_SCHEMA,
    stem,
    payments,
    mwbe_categories: [...new Set([...(categories || []), ...indexedCategories].filter(Boolean))].sort(),
    doing_business: register,
    campaign_finance: contributions,
    ...(records ? { lobbying: records.lobbying, council_funding: records.council_funding } : {}),
  };
}
