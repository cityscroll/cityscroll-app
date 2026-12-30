// Transport-neutral contract for one question: what is this company's contract
// record with the City? It answers from the published vendor contract record,
// one compiled record per vendor name on a registered Checkbook NYC expense
// contract. A registered amount is a ceiling, not money paid. Amounts of
// different strata and document codes are never added together.

import { readingDay } from "./reading_day.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const VENDOR_CONTRACT_RECORD_CAPABILITY_ID = "vendor.contract_record.get";
export const VENDOR_CONTRACT_RECORD_CAPABILITY_VERSION = "1.0.0";
export const VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE = "vendor.contract_record.get@1";
export const VENDOR_CONTRACT_RECORD_PROVIDER_ID = "worker-r2.vendor-contract-record.get";
export const VENDOR_CONTRACT_RECORD_SCHEMA = "cityscroll.vendor_contract_record.v1";
export const VENDOR_CONTRACT_RECORD_LIMITS = Object.freeze({
  companyMaximumLength: 240,
  maximumPrintedNames: 12,
  maximumStrata: 24,
  maximumAgencies: 25,
  maximumAwardMethods: 20,
  maximumFiscalYears: 20,
  maximumAboveOriginal: 24,
  maximumStatuses: 8,
  maximumMatches: 10,
  defaultContracts: 25,
  maximumContracts: 50,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const VENDOR_CONTRACT_RECORD_AVAILABILITY = Object.freeze(["available", "several_matches", "not_found", "unavailable"]);
export const VENDOR_CONTRACT_RECORD_MATCHES = Object.freeze(["exact_name", "company_name", "only_match"]);
export const VENDOR_CONTRACT_RECORD_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "one company's registered contract record, with strata kept apart" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "the record in sentences, with the ceiling stated and the contract list paged" }),
]);
export const REGISTERED_AMOUNT = Object.freeze({
  id: "registered_contract_amount",
  label: "Registered contract amount",
  definition: "A registered amount is the most a contract may pay. It is a ceiling, not money the City paid.",
});

const INPUT_FIELDS = new Set(["company", "contract_offset", "contract_limit"]);
const OUTPUT_FIELDS = Object.freeze(["capability_reference", "availability", "company", "measure", "matched_by", "record", "matches", "coverage", "freshness", "error"]);
const AMOUNT = /^-?\d+\.\d{2}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const WITHHELD = /PRIVACYSECURITY/;

const plain = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/** The producer's vendor key: upper case, "&" as AND, letters and digits only. */
/** A limit line as the reader sees it; the published line still says "strata". */
export function plainLimitLine(line) {
  return String(line ?? "").replace(/\bdifferent strata\b/g, "different contract groups");
}

const CONTRACT_GROUP_LABELS = Object.freeze({
  master_agreement_or_delivery_order_pool: "Master agreements or delivery order pools",
  public_entity_or_utility: "Public entities or utilities",
  statutory_mandate_or_exempt: "Statutory mandates or exemptions",
  intergovernmental_procurement: "Intergovernmental procurements",
  council_or_borough_discretionary: "Council or borough discretionary awards",
  standard: "Standard prime contracts",
});

/** The reader's name for a contract group. The record keeps the published key. */
export function contractGroupLabel(stratum) {
  const key = String(stratum ?? "");
  if (Object.hasOwn(CONTRACT_GROUP_LABELS, key)) return CONTRACT_GROUP_LABELS[key];
  const words = key.replaceAll("_", " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Not stated";
}

export function vendorContractKey(name) {
  return String(name ?? "").toUpperCase().replaceAll("&", "AND").replace(/[^A-Z0-9]/g, "");
}

export function vendorContractSlug(name) {
  return String(name ?? "").toLowerCase().replaceAll("&", " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function isWithheldVendorName(name) {
  return WITHHELD.test(vendorContractKey(name));
}

function boundRows(rows, maximum) {
  const list = Array.isArray(rows) ? rows : [];
  const returned = list.slice(0, maximum);
  return { rows: returned, total: list.length, returned: returned.length, cut: list.length > returned.length };
}

function contractPage(rows, offset, limit) {
  const list = Array.isArray(rows) ? rows : [];
  const returned = list.slice(offset, offset + limit);
  const next = offset + returned.length < list.length ? offset + returned.length : null;
  return {
    rows: returned,
    total: list.length,
    offset,
    returned: returned.length,
    limit,
    cut: next !== null,
    next_offset: next,
  };
}

/**
 * One published vendor record as the bounded block every reader gets.
 * Lists are cut to the declared maxima, and the contract list is one page.
 */
export function vendorContractRecordView(document, {
  record = null,
  contractOffset = 0,
  contractLimit = VENDOR_CONTRACT_RECORD_LIMITS.defaultContracts,
  includeContracts = true,
} = {}) {
  if (document?.schema !== VENDOR_CONTRACT_RECORD_SCHEMA || document.measure !== REGISTERED_AMOUNT.id) {
    throw new TypeError("contract record has an unexpected shape");
  }
  if (document.name_withheld || isWithheldVendorName(document.name)) {
    throw new TypeError("contract record name is withheld");
  }
  const printed = boundRows(document.names, VENDOR_CONTRACT_RECORD_LIMITS.maximumPrintedNames);
  const strata = boundRows(document.by_stratum, VENDOR_CONTRACT_RECORD_LIMITS.maximumStrata);
  const agencies = boundRows(document.by_agency, VENDOR_CONTRACT_RECORD_LIMITS.maximumAgencies);
  const methods = boundRows(document.by_award_method, VENDOR_CONTRACT_RECORD_LIMITS.maximumAwardMethods);
  const years = boundRows(document.by_fiscal_year, VENDOR_CONTRACT_RECORD_LIMITS.maximumFiscalYears);
  const above = boundRows(document.current_above_original, VENDOR_CONTRACT_RECORD_LIMITS.maximumAboveOriginal);
  const sub = document.as_subcontractor || null;
  const statuses = sub ? boundRows(sub.by_status, VENDOR_CONTRACT_RECORD_LIMITS.maximumStatuses) : null;
  const contracts = includeContracts
    ? contractPage(document.contract_list, contractOffset, contractLimit)
    : { rows: [], total: document.contract_list?.length || 0, offset: 0, returned: 0, limit: 0, cut: false, next_offset: null };
  return {
    measure: REGISTERED_AMOUNT.id,
    name: document.name,
    slug: document.slug,
    printed_names: printed.rows,
    contracts: document.contracts,
    first_fiscal_year: document.first_fiscal_year,
    last_fiscal_year: document.last_fiscal_year,
    by_stratum: strata.rows,
    by_agency: agencies.rows,
    by_award_method: methods.rows,
    by_fiscal_year: years.rows,
    current_above_original: above.rows,
    registration_timing: document.registration_timing,
    as_subcontractor: sub ? { ...sub, by_status: statuses.rows } : null,
    contract_list: contracts.rows,
    does_not_show: document.does_not_show,
    source: document.source,
    read_at: document.read_at,
    bounds: {
      printed_names: { total: printed.total, returned: printed.returned, cut: printed.cut },
      by_stratum: { total: strata.total, returned: strata.returned, cut: strata.cut },
      by_agency: { total: agencies.total, returned: agencies.returned, cut: agencies.cut },
      by_award_method: { total: methods.total, returned: methods.returned, cut: methods.cut },
      by_fiscal_year: { total: years.total, returned: years.returned, cut: years.cut },
      current_above_original: { total: above.total, returned: above.returned, cut: above.cut },
      subcontractor_statuses: statuses ? { total: statuses.total, returned: statuses.returned, cut: statuses.cut } : null,
      contract_list: {
        total: contracts.total,
        returned: contracts.returned,
        offset: contracts.offset,
        limit: contracts.limit,
        cut: contracts.cut || Boolean(document.contracts_list_cut),
        published_list_cut: Boolean(document.contracts_list_cut),
        next_offset: contracts.next_offset,
      },
    },
    record,
  };
}

/** Shrinks the contract page until the whole answer fits the research budget. */
export function fitContractRecordAnswer(answer, document, options) {
  // Leave room for the connector to attach record dates after this answer is built.
  const budget = RESEARCH_STRUCTURED_MAX_BYTES - 2048;
  let limit = options.contractLimit;
  let fitted = answer;
  while (researchResponseBytes(fitted) > budget && limit > 1 && fitted.record) {
    limit -= 1;
    const record = vendorContractRecordView(document, { ...options, contractLimit: limit });
    fitted = { ...fitted, record };
  }
  if (researchResponseBytes(fitted) > budget) {
    throw new TypeError("vendor.contract_record.get output exceeds the research response budget");
  }
  return fitted;
}

export const VENDOR_CONTRACT_RECORD_CAPABILITY = deepFreeze({
  id: VENDOR_CONTRACT_RECORD_CAPABILITY_ID,
  version: VENDOR_CONTRACT_RECORD_CAPABILITY_VERSION,
  reference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-object-read", machineFanOut: "low" },
  bounds: {
    input: {
      companyMaximumLength: VENDOR_CONTRACT_RECORD_LIMITS.companyMaximumLength,
      contractOffset: "non-negative integer",
      contractLimit: VENDOR_CONTRACT_RECORD_LIMITS.maximumContracts,
    },
    output: {
      maximumPrintedNames: VENDOR_CONTRACT_RECORD_LIMITS.maximumPrintedNames,
      maximumStrata: VENDOR_CONTRACT_RECORD_LIMITS.maximumStrata,
      maximumAgencies: VENDOR_CONTRACT_RECORD_LIMITS.maximumAgencies,
      maximumAwardMethods: VENDOR_CONTRACT_RECORD_LIMITS.maximumAwardMethods,
      maximumFiscalYears: VENDOR_CONTRACT_RECORD_LIMITS.maximumFiscalYears,
      maximumAboveOriginal: VENDOR_CONTRACT_RECORD_LIMITS.maximumAboveOriginal,
      maximumStatuses: VENDOR_CONTRACT_RECORD_LIMITS.maximumStatuses,
      maximumMatches: VENDOR_CONTRACT_RECORD_LIMITS.maximumMatches,
      maximumContracts: VENDOR_CONTRACT_RECORD_LIMITS.maximumContracts,
      maximumBytes: RESEARCH_STRUCTURED_MAX_BYTES,
    },
  },
  input: {
    schema: "cityscroll.capability.vendor_contract_record_get.input.v1",
    filters: {
      company: "a company name in any spelling, or a vendor id from organizations.browse@1",
      contract_offset: "where the contract list page starts; use next_offset from the previous answer",
      contract_limit: `how many contracts to return, at most ${VENDOR_CONTRACT_RECORD_LIMITS.maximumContracts}`,
    },
    limits: VENDOR_CONTRACT_RECORD_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.vendor_contract_record_get.output.v1",
    fields: OUTPUT_FIELDS,
    availability: VENDOR_CONTRACT_RECORD_AVAILABILITY,
    matchedBy: VENDOR_CONTRACT_RECORD_MATCHES,
    representations: VENDOR_CONTRACT_RECORD_REPRESENTATIONS,
    recordStates: "registered amounts are exact dollars as two-decimal text and are ceilings, not money paid; strata and document codes are listed side by side and are never added; spellings that differ only in case, spacing or punctuation are one vendor; a spelling is not an identity; several_matches lists vendors by name and adds nothing up; the withheld placeholder name is not shown",
  },
  provenance: {
    readModel: "vendor contract record release in the data store",
    identity: "record.slug, the vendor name with case, spacing and punctuation folded",
    sourceObservation: "record.record.url and record.record.sha256, the published record the answer was read from",
    coverage: "registered Checkbook NYC expense contracts, fiscal years 2010 through 2026, one row per contract under the prime vendor printed on it; subcontractor rows are a separate block and add to no prime figure",
  },
  freshness: {
    owner: "vendor contract record release",
    projection: "freshness.as_of is when the capture behind the record was read",
  },
  provider: {
    id: VENDOR_CONTRACT_RECORD_PROVIDER_ID,
    module: "worker/src/vendor_contract_record.mjs",
    export: "workerVendorContractRecord",
    store: "published vendor contract record in the data store",
    readModel: VENDOR_CONTRACT_RECORD_SCHEMA,
  },
  examples: [
    {
      input: { company: "North Pier Builders Inc" },
      output: { availability: "available", matched_by: "exact_name", measure: "registered_contract_amount", contracts: 3 },
    },
    { input: { company: "north pier" }, output: { availability: "several_matches", maximumMatches: VENDOR_CONTRACT_RECORD_LIMITS.maximumMatches } },
  ],
  adapters: [
    {
      id: "worker-http.vendor-contract-record@1",
      module: "worker/src/vendor_contract_record.mjs",
      kind: "http-route",
      route: "GET /vendor-contract-record",
      surface: "A company's registered contract record with the City",
      representations: VENDOR_CONTRACT_RECORD_REPRESENTATIONS,
    },
    {
      id: "mcp.get_vendor_contract_record@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "get_vendor_contract_record",
      route: "POST /mcp",
      surface: "MCP",
      representations: VENDOR_CONTRACT_RECORD_REPRESENTATIONS,
    },
  ],
});

export function normalizeVendorContractRecordInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("vendor.contract_record.get input must be an object");
  for (const field of Object.keys(input)) {
    if (!INPUT_FIELDS.has(field)) throw new TypeError(`vendor.contract_record.get does not accept field: ${field}`);
  }
  const company = plain(input.company);
  if (typeof input.company !== "string" || !/[a-z0-9]/i.test(company)) throw new TypeError("company is required");
  if (company.length > VENDOR_CONTRACT_RECORD_LIMITS.companyMaximumLength) {
    throw new TypeError(`company must be ${VENDOR_CONTRACT_RECORD_LIMITS.companyMaximumLength} characters or fewer`);
  }
  const offset = input.contract_offset == null ? 0 : input.contract_offset;
  const limit = input.contract_limit == null ? VENDOR_CONTRACT_RECORD_LIMITS.defaultContracts : input.contract_limit;
  if (!Number.isInteger(offset) || offset < 0) throw new TypeError("contract_offset must be a non-negative integer");
  if (!Number.isInteger(limit) || limit < 1 || limit > VENDOR_CONTRACT_RECORD_LIMITS.maximumContracts) {
    throw new TypeError(`contract_limit must be a whole number from 1 through ${VENDOR_CONTRACT_RECORD_LIMITS.maximumContracts}`);
  }
  return { company, contract_offset: offset, contract_limit: limit };
}

export function vendorContractRecordAnswer(company, fields) {
  return {
    capability_reference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE,
    company,
    measure: REGISTERED_AMOUNT,
    matched_by: null,
    record: null,
    matches: null,
    coverage: null,
    freshness: null,
    error: null,
    ...fields,
  };
}

function checkAmount(value, where) {
  if (!AMOUNT.test(String(value))) throw new TypeError(`vendor.contract_record.get ${where} is not a two-decimal figure`);
}

export function validateVendorContractRecordOutput(result, input) {
  const normalized = normalizeVendorContractRecordInput(input);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("vendor.contract_record.get provider must return an object");
  if (result.capability_reference !== VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE) throw new TypeError("vendor.contract_record.get capability reference drifted");
  if (Object.keys(result).length !== OUTPUT_FIELDS.length || OUTPUT_FIELDS.some((field) => !Object.hasOwn(result, field))) {
    throw new TypeError("vendor.contract_record.get output fields drifted");
  }
  const { availability, record, matches } = result;
  if (!VENDOR_CONTRACT_RECORD_AVAILABILITY.includes(availability)) throw new TypeError("vendor.contract_record.get availability is invalid");
  if (result.company !== normalized.company || result.measure?.id !== REGISTERED_AMOUNT.id) throw new TypeError("vendor.contract_record.get answered another question");
  if ((record !== null) !== (availability === "available") || (matches !== null) !== (availability === "several_matches")) {
    throw new TypeError("vendor.contract_record.get availability is inconsistent");
  }
  if (result.error !== { not_found: "not-found", unavailable: "unavailable" }[availability] && result.error !== null) {
    throw new TypeError("vendor.contract_record.get error is invalid");
  }
  if (["not_found", "unavailable"].includes(availability) !== (result.error !== null)) throw new TypeError("vendor.contract_record.get error is inconsistent");
  if (record) {
    if (!VENDOR_CONTRACT_RECORD_MATCHES.includes(result.matched_by) || !record.name || !SHA256.test(String(record.record?.sha256))) {
      throw new TypeError("vendor.contract_record.get record block is incomplete");
    }
    if (isWithheldVendorName(record.name)) throw new TypeError("vendor.contract_record.get showed a withheld name");
    if (!Number.isInteger(record.contracts) || !Array.isArray(record.by_stratum) || !record.registration_timing) {
      throw new TypeError("vendor.contract_record.get record block is incomplete");
    }
    for (const row of record.by_stratum) checkAmount(row.current_usd, "stratum amount");
    for (const row of record.by_agency) checkAmount(row.standard_usd, "agency amount");
    for (const row of record.current_above_original) {
      checkAmount(row.original_usd, "original amount");
      checkAmount(row.current_usd, "current amount");
    }
    const page = record.bounds?.contract_list;
    if (!page || page.returned !== record.contract_list.length || page.offset !== normalized.contract_offset) {
      throw new TypeError("vendor.contract_record.get contract page is invalid");
    }
    if (page.cut && page.next_offset == null && !page.published_list_cut) throw new TypeError("vendor.contract_record.get contract page is cut without a continuation");
  }
  if (matches) {
    if (!matches.length || matches.length > VENDOR_CONTRACT_RECORD_LIMITS.maximumMatches) throw new TypeError("vendor.contract_record.get matches are invalid");
    for (const match of matches) {
      if (!match.name || isWithheldVendorName(match.name) || !Number.isInteger(match.contracts)) throw new TypeError("vendor.contract_record.get match is incomplete");
    }
  }
  if (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES) throw new TypeError("vendor.contract_record.get output exceeds the research response budget");
  return result;
}

export async function executeVendorContractRecord(provider, input) {
  const normalized = normalizeVendorContractRecordInput(input);
  if (!provider || provider.capabilityReference !== VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE
      || provider.providerId !== VENDOR_CONTRACT_RECORD_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("vendor.contract_record.get requires the registered explicit provider");
  }
  return validateVendorContractRecordOutput(await provider.execute(normalized), input);
}

const usd = (amount) => {
  const [whole, part] = String(amount).replace("-", "").split(".");
  return `${String(amount).startsWith("-") ? "-" : ""}$${BigInt(whole).toLocaleString("en-US")}.${part}`;
};
const many = (value, one, plural = `${one}s`) => `${Number(value).toLocaleString("en-US")} ${value === 1 ? one : plural}`;

function span(record) {
  if (record.first_fiscal_year == null) return "no prime contract";
  return record.first_fiscal_year === record.last_fiscal_year
    ? `fiscal year ${record.first_fiscal_year}`
    : `fiscal years ${record.first_fiscal_year} through ${record.last_fiscal_year}`;
}

/** The record in sentences. A registered amount is named as a ceiling. */
export function formatVendorContractRecordText(result) {
  if (result.availability === "unavailable") return "The published vendor contract record is unavailable right now.";
  if (result.availability === "not_found") {
    const years = result.coverage?.fiscal_years;
    const held = Array.isArray(years) ? ` in fiscal years ${years[0]} through ${years[1]}` : "";
    return `No vendor contract record is held for a company named "${result.company}"${held}. A spelling is not an identity. Try fewer words of the name.`;
  }
  if (result.availability === "several_matches") {
    return [
      `${many(result.coverage.matching_vendors, "vendor name")} match "${result.company}". Ask again with one of these names. A registered amount is a ceiling, not money paid, and these names are not added together.`,
      ...result.matches.map((match, index) => `${index + 1}. ${match.name}: ${many(match.contracts, "contract")}, ${span(match)}`),
    ].join("\n");
  }
  const record = result.record;
  const agencies = record.bounds.by_agency.total;
  const lines = [
    `${record.name} is the prime vendor on ${many(record.contracts, "registered contract")} with ${many(agencies, "agency", "agencies")}, ${span(record)}. A registered amount is a ceiling, not money the City paid. A spelling is not an identity.`,
    "By contract group and document code. These lines are not added together:",
    ...record.by_stratum.map((row) => `- ${contractGroupLabel(row.stratum)}, ${row.document_code}: ${many(row.contracts, "contract")}, current registered amount ${usd(row.current_usd)}`),
  ];
  if (record.bounds.by_stratum.cut) lines.push(`The list of contract groups is cut: ${record.bounds.by_stratum.returned} of ${record.bounds.by_stratum.total} shown.`);
  const timing = record.registration_timing;
  lines.push(`Registration timing, among ${many(timing.contracts, "contract")} read for it: ${many(timing.over_30_days, "contract")} more than 30 days after the start date, ${timing.over_90_days} more than 90 days, ${timing.over_365_days} more than 365 days, and ${many(timing.after_end_date, "contract")} after the end date. A late registration does not show whose delay it was.`);
  if (timing.pool_contracts_not_read) lines.push(`${many(timing.pool_contracts_not_read, "master agreement")} set aside from those counts.`);
  if (record.as_subcontractor) {
    const sub = record.as_subcontractor;
    lines.push(`Also named as a subcontractor on ${many(sub.rows, "row")} under ${many(sub.prime_contracts, "prime contract")} and ${many(sub.prime_vendors, "prime vendor")}. Registered subcontract amount ${usd(sub.current_usd)}, every printed status included. That amount is not money on top of the prime contract, and it is not money paid.`);
  }
  const page = record.bounds.contract_list;
  lines.push(`Contract list: ${page.returned} of ${page.total}${page.published_list_cut ? " (the published list itself is cut at 200)" : ""}, starting at ${page.offset}.`);
  if (page.next_offset != null) lines.push(`Ask again with contract_offset ${page.next_offset} for the next page.`);
  lines.push(...(record.does_not_show || []).map((line) => `Does not show: ${plainLimitLine(line)}`));
  lines.push(`Source: ${record.source?.name || "Checkbook NYC"}. Read ${readingDay(record.read_at)}. Record: ${record.record?.url || record.slug}`);
  return lines.join("\n");
}
