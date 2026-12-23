#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readAnalyticalProjectionDocument } from "./lib/analytical_projection_io.mjs";

const categories = {
  mwbe: ["Asian American", "Black American", "Hispanic American", "Native American", "Women (Non-Minority)"],
  other: ["Emerging (Non-Minority)", "Individuals and Others", "Non-M/WBE"],
};
const minimum = 20;
const category = row => row.prime_vendor_mwbe_category?.trim() || null;
const certified = row => categories.mwbe.includes(category(row));
const amount = row => row.original_registered_amount;

function grouped(rows, key, summarize) {
  return Object.fromEntries(Object.entries(Object.groupBy(rows, key)).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0).map(([name, group]) => [name, summarize(group)]));
}

function cell(rows) {
  const primes = rows.filter(certified);
  const result = {
    contracts: rows.length,
    mwbe_contracts: primes.length,
    by_category: grouped(rows, category, group => group.length),
  };
  if (rows.length < minimum) return result;
  result.count_share = primes.length / rows.length;
  if (rows.every(row => Number.isFinite(amount(row)))) {
    const cents = group => group.reduce((sum, row) => sum + Math.round(amount(row) * 100), 0);
    const total = cents(rows);
    if (total > 0) result.amount_share = cents(primes) / total;
  }
  return result;
}

function period(rows) {
  return {
    ...cell(rows),
    by_industry: grouped(rows.filter(row => row.industry), row => row.industry, cell),
  };
}

export function buildShare({ rows, snapshot_date, source_population: source }, report = () => {}) {
  if (!rows.length || rows.length !== source.normalized_unique_contracts ||
      !snapshot_date || !source.source_fiscal_years?.length ||
      new Set(rows.map(row => row.prime_contract_id)).size !== rows.length) {
    throw new Error("Expected a complete, dated, unique registered-contract population");
  }
  const counted = rows.filter(category);
  const none = rows.length - counted.length;
  const counts = grouped(counted, category, group => group.length);
  report({ contracts: rows.length, by_category: counts, none });
  if (none * 10 > rows.length) throw new Error("More than 10% of contracts have no usable category");
  for (const value of Object.keys(counts)) {
    if (!categories.mwbe.includes(value) && !categories.other.includes(value)) {
      throw new Error("Unmapped Checkbook category: " + value);
    }
  }
  // Earlier projections collapsed conflicting and absent categories to the same null.
  const ambiguous = source.ambiguous_mwbe_category_contracts ?? null;
  if (ambiguous !== null && (!Number.isInteger(ambiguous) || ambiguous < 0 || ambiguous > none)) {
    throw new Error("Category exclusions disagree with the population");
  }
  if (counted.some(row => !row.agency || !Number.isInteger(row.registration_fiscal_year) ||
      row.registration_fiscal_year <= 0)) throw new Error("Cannot assign agency or registration fiscal year");
  const agencies = Object.entries(Object.groupBy(counted, row => row.agency)).map(([agency, contracts]) => ({
    agency,
    all_years: period(contracts),
    by_fiscal_year: grouped(contracts, row => row.registration_fiscal_year, period),
  })).sort((a, b) => b.all_years.contracts - a.all_years.contracts || a.agency.localeCompare(b.agency, "en"));
  return {
    schema: "cityscroll.agency_mwbe_contract_share.v1",
    source_contract_id: "checkbook-contracts",
    as_of: snapshot_date,
    fiscal_years: source.source_fiscal_years,
    label: "Derived share of registered Checkbook NYC prime contracts held by City-certified M/WBE vendors. Excludes subcontracts. This is not the City's official M/WBE utilization figure, which annual reports calculate on a different base.",
    method: "Each prime contract counts once. Exclude absent or conflicting categories from both shares. Group by registration fiscal year and published industry. Shares are fractions. Amount share uses original_registered_amount when every amount is present and the total is positive.",
    minimum_contracts_for_shares: minimum,
    categories,
    population: rows.length,
    excluded: { ambiguous_or_missing: none, ambiguous },
    citywide: cell(counted),
    agencies,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const input = process.argv[2] || new URL("../site/data/analytics_registered_contracts.json", import.meta.url);
  const output = process.argv[3] || new URL("../site/data/agency_mwbe_contract_share.json", import.meta.url);
  const projection = readAnalyticalProjectionDocument(input);
  // Only attach legacy exclusion evidence to the exact index its receipt covers.
  const receiptPath = new URL("../warehouse/receipts/proof/analytics_registered_contracts_population_latest.json", import.meta.url);
  if (projection.source_population?.ambiguous_mwbe_category_contracts == null && existsSync(receiptPath)) {
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    if (receipt.materialization?.index_sha256 === createHash("sha256").update(readFileSync(input)).digest("hex")) {
      projection.source_population.ambiguous_mwbe_category_contracts = receipt.population.blocked.ambiguous_mwbe_category_contracts;
    }
  }
  const result = buildShare(projection, console.log);
  for (const { agency, all_years: total } of [
    { agency: "Citywide", all_years: result.citywide }, ...result.agencies.slice(0, 10),
  ]) {
    const share = total.count_share === undefined ? "" : (100 * total.count_share).toFixed(2) + "%";
    console.log(agency, total.mwbe_contracts, "/", total.contracts, share);
  }
  writeFileSync(output, JSON.stringify(result) + "\n");
}
