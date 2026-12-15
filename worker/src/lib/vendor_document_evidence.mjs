// Optional evidence for the canonical vendor document. All reads are supplied
// by the Contracts adapter and resolve CityScroll-owned snapshots.
import { entriesFor, openOrganizationIndex, ordinalForStem } from "../../../site/organization_search.mjs";
import { PAYMENT_ANALYTICAL_PROJECTION_URL } from "../../../site/analytical_payment_projection.mjs";
import { vendorStem } from "../../../site/vendor_stem.mjs";
import { normalizeDoingBusinessEntity } from "./doing_business_join.mjs";

export const VENDOR_EVIDENCE_SCHEMA = "cityscroll.vendor_evidence.v1";
const BUSINESS_CONTRIBUTOR_CODES = new Set(["CORP", "LLC", "PART"]);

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
