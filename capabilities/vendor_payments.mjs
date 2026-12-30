// Transport-neutral contract for one question: how much did the City pay this
// company? It answers from the published payment totals, one record per payee
// name as Checkbook NYC prints it. A payment total is money the City paid. It is
// never contract value, and the output says so in its own fields.

import { readingDay } from "./reading_day.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const VENDOR_PAYMENTS_CAPABILITY_ID = "vendor.payments.get";
export const VENDOR_PAYMENTS_CAPABILITY_VERSION = "1.0.0";
export const VENDOR_PAYMENTS_CAPABILITY_REFERENCE = "vendor.payments.get@1";
export const VENDOR_PAYMENTS_PROVIDER_ID = "worker-r2.vendor-payments.get";
export const VENDOR_PAYMENTS_RECORD_SCHEMA = "cityscroll.vendor_payments.v1";
export const VENDOR_PAYMENTS_LIMITS = Object.freeze({
  companyMaximumLength: 240,
  maximumAgenciesPerYear: 25,
  maximumYears: 12,
  maximumRelatedPayees: 12,
  maximumMatches: 10,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const VENDOR_PAYMENTS_AVAILABILITY = Object.freeze(["available", "several_matches", "not_found", "unavailable"]);
export const VENDOR_PAYMENTS_MATCHES = Object.freeze(["exact_name", "company_name", "only_match"]);
export const VENDOR_PAYMENTS_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "one company's payment totals by fiscal year and agency" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "the totals in sentences, with the agency split and related payees" }),
]);
export const MONEY_PAID = Object.freeze({
  id: "money_paid",
  label: "Money the City paid",
  definition: "Payments the City made to this company as the main contractor, added up from Checkbook NYC spending records. This is not contract value: a contract's value is what the City agreed to spend over its whole term.",
});
export const RELATED_PAYEES_NOTE = "Each related payee is paid under its own name and is not counted in this company's total. A shared name does not prove shared ownership.";

const INPUT_FIELDS = new Set(["company"]);
const OUTPUT_FIELDS = Object.freeze(["capability_reference", "availability", "company", "measure", "matched_by", "payments", "matches", "coverage", "freshness", "error"]);
const AMOUNT = /^-?\d+\.\d{2}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const plain = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function cents(amount) {
  if (!AMOUNT.test(String(amount))) throw new TypeError(`payment amount is not a two-decimal figure: ${amount}`);
  return BigInt(String(amount).replace(".", ""));
}

function dollars(value) {
  const digits = String(value < 0n ? -value : value).padStart(3, "0");
  return `${value < 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Adds rows of `{ payments, amount_usd }` exactly, in cents. */
export function addPayments(rows) {
  return {
    payments: rows.reduce((total, row) => total + row.payments, 0),
    amount_usd: dollars(rows.reduce((total, row) => total + cents(row.amount_usd), 0n)),
  };
}

const figures = ({ fiscal_year: fiscalYear, payments, amount_usd: amountUsd }) => (
  { fiscal_year: fiscalYear, payments, amount_usd: amountUsd }
);

/** Finished years newest first, then the year still running, so a part year never reads as the latest total. */
export function finishedYearsFirst(byYear) {
  return [...byYear.filter((year) => year.complete), ...byYear.filter((year) => !year.complete)];
}

/** When the newest payments among these years were read. */
export function newestPaymentRead(byYear) {
  return byYear.reduce((newest, year) => (year.read_at > newest ? year.read_at : newest), "");
}

/**
 * One published payee record as the bounded block every reader gets: the
 * dossier, the tool, the HTTP answer and the vendor page.
 */
export function vendorPaymentsView(document, {
  record = null,
  agencies = VENDOR_PAYMENTS_LIMITS.maximumAgenciesPerYear,
} = {}) {
  if (document?.schema !== VENDOR_PAYMENTS_RECORD_SCHEMA || document.measure !== MONEY_PAID.id || !Array.isArray(document.by_year) || !document.by_year.length) {
    throw new TypeError("payment record has an unexpected shape");
  }
  const byYear = finishedYearsFirst(document.by_year.slice(0, VENDOR_PAYMENTS_LIMITS.maximumYears).map((year) => {
    const rest = year.by_agency.slice(agencies);
    return {
      ...figures(year),
      complete: year.complete,
      first_issue_date: year.first_issue_date,
      last_issue_date: year.last_issue_date,
      read_at: year.read_at,
      agency_count: year.by_agency.length,
      by_agency: year.by_agency.slice(0, agencies),
      other_agencies: rest.length ? { agency_count: rest.length, ...addPayments(rest) } : null,
    };
  }));
  const [lead] = byYear;
  const unfinished = byYear.find((year) => !year.complete);
  // A payee's record marks its own years. A related payee's years are read from the
  // same captures, so the same year is finished or running for both.
  const newestFinished = byYear.find((year) => year.complete)?.fiscal_year ?? -Infinity;
  const relatedYear = (year) => ({
    ...figures(year),
    complete: unfinished ? year.fiscal_year < unfinished.fiscal_year : year.fiscal_year <= newestFinished,
  });
  return {
    measure: MONEY_PAID.id,
    name: document.name,
    slug: document.slug,
    printed_names: document.names,
    lead_year: { ...figures(lead), complete: lead.complete, agency_count: lead.agency_count, read_at: lead.read_at },
    total: { fiscal_years: byYear.map((year) => year.fiscal_year), includes_unfinished_year: Boolean(unfinished), ...addPayments(byYear) },
    by_year: byYear,
    related_payees: (document.related || []).slice(0, VENDOR_PAYMENTS_LIMITS.maximumRelatedPayees)
      .map(({ slug, name, kind, by_year: years }) => ({ slug, name, kind, by_year: finishedYearsFirst(years.map(relatedYear)) })),
    related_payees_note: document.related?.length ? RELATED_PAYEES_NOTE : null,
    source: document.source,
    record,
  };
}

export const VENDOR_PAYMENTS_CAPABILITY = deepFreeze({
  id: VENDOR_PAYMENTS_CAPABILITY_ID,
  version: VENDOR_PAYMENTS_CAPABILITY_VERSION,
  reference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-object-read", machineFanOut: "low" },
  bounds: {
    input: { companyMaximumLength: VENDOR_PAYMENTS_LIMITS.companyMaximumLength },
    output: {
      maximumAgenciesPerYear: VENDOR_PAYMENTS_LIMITS.maximumAgenciesPerYear,
      maximumYears: VENDOR_PAYMENTS_LIMITS.maximumYears,
      maximumRelatedPayees: VENDOR_PAYMENTS_LIMITS.maximumRelatedPayees,
      maximumMatches: VENDOR_PAYMENTS_LIMITS.maximumMatches,
      maximumBytes: RESEARCH_STRUCTURED_MAX_BYTES,
    },
  },
  input: {
    schema: "cityscroll.capability.vendor_payments_get.input.v1",
    filters: { company: "a company name in any spelling, or a vendor id from organizations.browse@1" },
    limits: VENDOR_PAYMENTS_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.vendor_payments_get.output.v1",
    fields: OUTPUT_FIELDS,
    availability: VENDOR_PAYMENTS_AVAILABILITY,
    matchedBy: VENDOR_PAYMENTS_MATCHES,
    representations: VENDOR_PAYMENTS_REPRESENTATIONS,
    recordStates: "amounts are exact dollars as two-decimal text; a fiscal year runs July 1 through June 30 and is named for the year it ends; complete is false while a year's payments are still being made; spellings that differ only in case, spacing or punctuation are one payee; joint ventures and similar names stay separate payees with their own totals; several_matches lists payees by name and adds nothing up",
  },
  provenance: {
    readModel: "vendor-payments release in the data store",
    identity: "payments.slug, the payee name with case, spacing and punctuation folded",
    sourceObservation: "payments.record.url and payments.record.sha256, the published record the answer was read from",
    coverage: "every prime payment in the fiscal years held; sub-vendor payments and payroll are left out so no dollar is counted twice",
  },
  freshness: {
    owner: "vendor-payments release",
    projection: "freshness.as_of is the newest reading of Checkbook NYC in the answer; by_year[].read_at dates each year",
  },
  provider: {
    id: VENDOR_PAYMENTS_PROVIDER_ID,
    module: "worker/src/vendor_payments.mjs",
    export: "workerVendorPayments",
    store: "published payment totals in the data store",
    readModel: VENDOR_PAYMENTS_RECORD_SCHEMA,
  },
  examples: [
    {
      input: { company: "AECOM USA Inc" },
      output: { availability: "available", matched_by: "exact_name", measure: "money_paid", fiscal_year: 2026, payments: 11835, amount_usd: "108535490.43" },
    },
    { input: { company: "engineering" }, output: { availability: "several_matches", maximumMatches: VENDOR_PAYMENTS_LIMITS.maximumMatches } },
  ],
  adapters: [
    {
      id: "worker-http.vendor-payments@1",
      module: "worker/src/vendor_payments.mjs",
      kind: "http-route",
      route: "GET /vendor-payments",
      surface: "City payments to one company",
      representations: VENDOR_PAYMENTS_REPRESENTATIONS,
    },
    {
      id: "mcp.get_vendor_payments@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "get_vendor_payments",
      route: "POST /mcp",
      surface: "MCP",
      representations: VENDOR_PAYMENTS_REPRESENTATIONS,
    },
  ],
});

export function normalizeVendorPaymentsInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("vendor.payments.get input must be an object");
  for (const field of Object.keys(input)) {
    if (!INPUT_FIELDS.has(field)) throw new TypeError(`vendor.payments.get does not accept field: ${field}`);
  }
  const company = plain(input.company);
  if (typeof input.company !== "string" || !/[a-z0-9]/i.test(company)) throw new TypeError("company is required");
  if (company.length > VENDOR_PAYMENTS_LIMITS.companyMaximumLength) {
    throw new TypeError(`company must be ${VENDOR_PAYMENTS_LIMITS.companyMaximumLength} characters or fewer`);
  }
  return { company };
}

export function vendorPaymentsAnswer(company, fields) {
  return {
    capability_reference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE,
    company,
    measure: MONEY_PAID,
    matched_by: null,
    payments: null,
    matches: null,
    coverage: null,
    freshness: null,
    error: null,
    ...fields,
  };
}

function checkFigures(row, where) {
  if (!Number.isInteger(row?.fiscal_year) || !Number.isInteger(row.payments) || !AMOUNT.test(String(row.amount_usd))) {
    throw new TypeError(`vendor.payments.get ${where} is incomplete`);
  }
}

export function validateVendorPaymentsOutput(result, input) {
  const { company } = normalizeVendorPaymentsInput(input);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("vendor.payments.get provider must return an object");
  if (result.capability_reference !== VENDOR_PAYMENTS_CAPABILITY_REFERENCE) throw new TypeError("vendor.payments.get capability reference drifted");
  if (Object.keys(result).length !== OUTPUT_FIELDS.length || OUTPUT_FIELDS.some((field) => !Object.hasOwn(result, field))) {
    throw new TypeError("vendor.payments.get output fields drifted");
  }
  const { availability, payments, matches } = result;
  if (!VENDOR_PAYMENTS_AVAILABILITY.includes(availability)) throw new TypeError("vendor.payments.get availability is invalid");
  if (result.company !== company || result.measure?.id !== MONEY_PAID.id) throw new TypeError("vendor.payments.get answered another question");
  if ((payments !== null) !== (availability === "available") || (matches !== null) !== (availability === "several_matches")) {
    throw new TypeError("vendor.payments.get availability is inconsistent");
  }
  if (result.error !== { not_found: "not-found", unavailable: "unavailable" }[availability] && result.error !== null) throw new TypeError("vendor.payments.get error is invalid");
  if (["not_found", "unavailable"].includes(availability) !== (result.error !== null)) throw new TypeError("vendor.payments.get error is inconsistent");
  if (payments) {
    if (!VENDOR_PAYMENTS_MATCHES.includes(result.matched_by) || !payments.name || !payments.by_year?.length || !SHA256.test(String(payments.record?.sha256))) {
      throw new TypeError("vendor.payments.get payment block is incomplete");
    }
    checkFigures(payments.lead_year, "leading year");
    for (const year of payments.by_year) {
      checkFigures(year, "fiscal year");
      const parts = [...year.by_agency, ...(year.other_agencies ? [year.other_agencies] : [])];
      const sum = addPayments(parts);
      if (sum.payments !== year.payments || sum.amount_usd !== year.amount_usd) throw new TypeError("vendor.payments.get agencies do not add up to the year");
    }
    for (const payee of payments.related_payees) payee.by_year.forEach((year) => checkFigures(year, "related payee"));
  }
  if (matches) {
    if (!matches.length || matches.length > VENDOR_PAYMENTS_LIMITS.maximumMatches || !Number.isInteger(result.coverage?.matching_payees)) {
      throw new TypeError("vendor.payments.get matches are invalid");
    }
    for (const match of matches) match.by_year.forEach((year) => checkFigures(year, "match"));
  }
  if (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES) throw new TypeError("vendor.payments.get output exceeds the research response budget");
  return result;
}

export async function executeVendorPayments(provider, input) {
  const normalized = normalizeVendorPaymentsInput(input);
  if (!provider || provider.capabilityReference !== VENDOR_PAYMENTS_CAPABILITY_REFERENCE
      || provider.providerId !== VENDOR_PAYMENTS_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("vendor.payments.get requires the registered explicit provider");
  }
  return validateVendorPaymentsOutput(await provider.execute(normalized), input);
}

const usd = (amount) => {
  const [whole, part] = String(amount).replace("-", "").split(".");
  return `${String(amount).startsWith("-") ? "-" : ""}$${BigInt(whole).toLocaleString("en-US")}.${part}`;
};
const many = (value, one, plural = `${one}s`) => `${Number(value).toLocaleString("en-US")} ${value === 1 ? one : plural}`;

function yearLine(year) {
  return `Fiscal ${year.fiscal_year}${year.complete === false ? " so far" : ""}: ${usd(year.amount_usd)} in ${many(year.payments, "payment")}`;
}

/** The totals in sentences, for a dossier or an answer about one company. */
export function formatVendorPaymentsBlock(payments) {
  const lead = payments.lead_year;
  const year = payments.by_year.find((row) => row.fiscal_year === lead.fiscal_year);
  const lines = [
    `The City paid ${payments.name} ${usd(lead.amount_usd)} in fiscal year ${lead.fiscal_year}${lead.complete ? "" : " so far"}, in ${many(lead.payments, "payment")} from ${many(lead.agency_count, "agency", "agencies")}. This is money paid, not contract value.`,
    `By agency, fiscal ${lead.fiscal_year}:`,
    ...year.by_agency.map((row) => `- ${row.agency}: ${usd(row.amount_usd)} in ${many(row.payments, "payment")}`),
  ];
  if (year.other_agencies) lines.push(`- ${many(year.other_agencies.agency_count, "other agency", "other agencies")}: ${usd(year.other_agencies.amount_usd)} in ${many(year.other_agencies.payments, "payment")}`);
  const finished = payments.by_year.filter((row) => row.complete);
  if (finished.length > 1) lines.push("By finished fiscal year:", ...finished.map((row) => `- ${yearLine(row)}`));
  const running = payments.by_year.find((row) => !row.complete);
  if (running && finished.length) lines.push(`The current year is not finished. ${yearLine(running)}, read ${readingDay(running.read_at)}.`);
  if (payments.related_payees.length) {
    lines.push("Related payees, paid separately and not counted above. A shared name does not prove shared ownership:");
    lines.push(...payments.related_payees.map((payee) => `- ${payee.name}${payee.kind === "joint_venture" ? " (joint venture)" : ""}: ${payee.by_year.map(yearLine).join("; ")}`));
  }
  lines.push(`Source: ${payments.source?.name || "Checkbook NYC"}. Fiscal ${lead.fiscal_year} was read ${readingDay(lead.read_at)}. Record: ${payments.record?.url || payments.slug}`);
  return lines.join("\n");
}

export function formatVendorPaymentsText(result) {
  if (result.availability === "unavailable") return "City payment totals are unavailable right now.";
  if (result.availability === "not_found") {
    return `No City payment is held for a company named "${result.company}" in fiscal ${result.coverage.fiscal_years.map((year) => year.fiscal_year).join(", ")}. Try fewer words of the name. A company can hold a contract and have no payment yet: browse_organizations finds those.`;
  }
  if (result.availability === "several_matches") {
    return [
      `${many(result.coverage.matching_payees, "payee name")} match "${result.company}". Ask again with one of these names. Each amount is money paid, not contract value.`,
      ...result.matches.map((match, index) => `${index + 1}. ${match.name}: ${match.by_year.map(yearLine).join("; ")}`),
    ].join("\n");
  }
  return formatVendorPaymentsBlock(result.payments);
}
