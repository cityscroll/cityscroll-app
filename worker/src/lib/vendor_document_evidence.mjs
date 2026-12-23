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

function rememberToken(bag, name, value) {
  const token = `|${value}|`;
  if (!value || bag[name].includes(token)) return;
  bag[name] += token;
}

function collectToken(names, name) {
  if (name && !names.includes(name)) names.push(name);
}

function sortedTokens(packed) {
  const names = [];
  for (const name of packed.split("|")) collectToken(names, name);
  names.sort(compareText);
  return names;
}

function encodeFiling(filing) {
  const bag = { agencies: "", subjects: "", council: "" };
  const targets = filing?.lobbyist_typed_targets || [];
  const periodicTargets = filing?.periodic_typed_targets || [];
  const subjects = filing?.lobbyist_subjects || [];
  const periodicSubjects = filing?.periodic_subjects || [];
  for (const target of targets) noteTarget(bag, target);
  for (const target of periodicTargets) noteTarget(bag, target);
  for (const subject of subjects) noteSubject(bag, subject);
  for (const subject of periodicSubjects) noteSubject(bag, subject);
  const cents = compensationCents(filing?.compensation_total);
  return [
    text(filing?.report_year),
    cents == null ? "" : String(cents),
    text(filing?.lobbyist_name),
    bag.agencies,
    bag.subjects,
    bag.council ? "1" : "0",
  ].join("\t");
}

function noteTarget(bag, target) {
  if (target?.kind === "agency") rememberToken(bag, "agencies", text(target.agency?.canonical_name));
  if (target?.kind === "council_member" && target.person) bag.council = "1";
}

function noteSubject(bag, subject) {
  rememberToken(bag, "subjects", SUBJECT_LABEL[subject?.key] || "");
}

function collectClientName(names, link) {
  if (link?.method === EXACT_VENDOR_STEM_METHOD && link.org_key === link.vendor_stem) return;
  const name = text(link?.lobbying_client_name);
  if (name && !names.includes(name)) names.push(name);
}

function matchLabel(links) {
  const names = [];
  for (const link of links) collectClientName(names, link);
  names.sort(compareText);
  return names.length ? `matched by name: ${names.join("; ")}` : null;
}

function mergeFilingLine(yearOrder, bag, line) {
  const [year, centsRaw, firm, agencies, subjects, council] = String(line || "").split("\t");
  if (!year) return;
  if (council === "1") bag.council = true;
  for (const agency of agencies.split("|")) rememberToken(bag, "agencies", agency);
  for (const subject of subjects.split("|")) rememberToken(bag, "subjects", subject);
  let entry = null;
  for (const candidate of yearOrder) {
    if (candidate.year === year) entry = candidate;
  }
  if (!entry) {
    entry = { year, cents: null, firms: [] };
    yearOrder.push(entry);
    if (!bag.first || compareText(year, bag.first) < 0) bag.first = year;
    if (!bag.last || compareText(year, bag.last) > 0) bag.last = year;
  }
  if (centsRaw) entry.cents = (entry.cents ?? 0) + Number(centsRaw);
  if (firm && !entry.firms.includes(firm)) entry.firms.push(firm);
}

function lobbyingFromFilings(filings, links) {
  const encoded = [];
  for (const filing of filings) encoded.push(encodeFiling(filing));
  return assembleLobbying(encoded, links);
}

function assembleLobbying(encoded, links) {
  const yearOrder = [];
  const bag = { agencies: "", subjects: "", council: false, first: "", last: "" };
  for (const line of encoded) mergeFilingLine(yearOrder, bag, line);
  if (!yearOrder.length) return null;
  yearOrder.sort((left, right) => compareText(right.year, left.year));
  return {
    source_url: LOBBYING_SOURCE_URL,
    match_label: matchLabel(links),
    first_year: bag.first,
    last_year: bag.last,
    council_members_named: bag.council,
    agencies: sortedTokens(bag.agencies),
    subjects: sortedTokens(bag.subjects),
    years: yearOrder.map((row) => ({
      year: row.year,
      compensation: row.cents == null ? null : dollars(row.cents),
      firms: row.firms,
    })),
  };
}

async function appendOrgFilings(readFile, filings, seen, link) {
  const orgKey = text(link?.org_key);
  if (!orgKey || seen.includes(orgKey)) return;
  seen.push(orgKey);
  const shard = await readFile(lobbyingShardPath(orgKey)).catch(() => null);
  const rows = shard?.schema === LOBBYING_SHARD_SCHEMA ? shard.organizations?.[orgKey] : null;
  if (!Array.isArray(rows)) return;
  for (const row of rows) filings.push(row);
}

async function lobbyingForVendor(readFile, stem) {
  const linksDoc = await readFile(LOBBYING_LINKS_PATH).catch(() => null);
  if (linksDoc?.schema !== LOBBYING_LINKS_SCHEMA || !Array.isArray(linksDoc.links)) return null;
  const links = linksDoc.links.filter((link) => link?.vendor_stem === stem && text(link.org_key));
  if (!links.length) return null;
  const filings = [];
  const seen = [];
  for (const link of links) await appendOrgFilings(readFile, filings, seen, link);
  return lobbyingFromFilings(filings, links);
}

function emptyFundingYear(year) {
  return { fiscal_year: year, awards: [], cents: null };
}

function fundingAward(row) {
  return {
    fiscal_year: row.fiscal_year,
    sponsor: text(row.council_member) || null,
    amount: typeof row.amount === "number" && Number.isFinite(row.amount) ? row.amount : null,
    agency: text(row.agency_name) || text(row.agency) || null,
    program: text(row.program_name) || null,
  };
}

function addFundingAward(bucket, row) {
  const award = fundingAward(row);
  bucket.awards.push(award);
  if (award.amount != null) bucket.cents = (bucket.cents ?? 0) + Math.round(award.amount * 100);
}

function rememberOlderYear(state, year, awardCount) {
  const token = `|${year}|`;
  if (!state.olderYears.includes(token)) state.olderYears += token;
  state.olderAwardCount += awardCount;
}

function oldestFundingSlot(state) {
  let which = "a";
  let year = state.a.fiscal_year;
  if (state.b && state.b.fiscal_year < year) {
    which = "b";
    year = state.b.fiscal_year;
  }
  if (state.c && state.c.fiscal_year < year) {
    which = "c";
  }
  return which;
}

function considerFundingRow(state, row) {
  const year = row.fiscal_year;
  if (state.a?.fiscal_year === year) return addFundingAward(state.a, row);
  if (state.b?.fiscal_year === year) return addFundingAward(state.b, row);
  if (state.c?.fiscal_year === year) return addFundingAward(state.c, row);
  if (!state.a) {
    state.a = emptyFundingYear(year);
    return addFundingAward(state.a, row);
  }
  if (!state.b) {
    state.b = emptyFundingYear(year);
    return addFundingAward(state.b, row);
  }
  if (!state.c) {
    state.c = emptyFundingYear(year);
    return addFundingAward(state.c, row);
  }
  const which = oldestFundingSlot(state);
  const oldest = state[which];
  if (year < oldest.fiscal_year) return rememberOlderYear(state, year, 1);
  rememberOlderYear(state, oldest.fiscal_year, oldest.awards.length);
  state[which] = emptyFundingYear(year);
  return addFundingAward(state[which], row);
}

function finishFundingYear(bucket) {
  return {
    fiscal_year: bucket.fiscal_year,
    total: bucket.cents == null ? null : dollars(bucket.cents),
    awards: bucket.awards,
  };
}

function councilFundingForRows(rows) {
  const state = { a: null, b: null, c: null, olderAwardCount: 0, olderYears: "" };
  for (const row of rows) considerFundingRow(state, row);
  const shown = [state.a, state.b, state.c].filter(Boolean).sort((left, right) => right.fiscal_year - left.fiscal_year);
  if (!shown.length) return null;
  return {
    source_url: COUNCIL_FUNDING_SOURCE_URL,
    older_award_count: state.olderAwardCount,
    older_year_count: state.olderYears.split("|").filter(Boolean).length,
    years: shown.map(finishFundingYear),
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

export async function readVendorEvidence(readFile, stem, { contractIds, names, categories }) {
  const [payments, register, contributions, indexedCategories] = await Promise.all([
    readFile(PAYMENT_ANALYTICAL_PROJECTION_URL).then((doc) => vendorPayments(doc, stem, contractIds)).catch(() => null),
    readFile("data/doing_business_warehouse_lookup.json").then((doc) => doingBusiness(doc, stem)).catch(() => null),
    readFile("data/official_cfb_influence_lookup.json").then((doc) => campaignFinance(doc, stem, names)).catch(() => null),
    categories?.length ? [] : checkbookCategories(readFile, stem).catch(() => []),
  ]);
  return {
    schema: VENDOR_EVIDENCE_SCHEMA,
    stem,
    payments,
    mwbe_categories: [...new Set([...(categories || []), ...indexedCategories].filter(Boolean))].sort(),
    doing_business: register,
    campaign_finance: contributions,
  };
}
