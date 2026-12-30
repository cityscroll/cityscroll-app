// Transport-neutral contract for one question: what does the State's yearly
// list say about the MTA's contracts since 2018? It answers from the published
// list: contracts the State numbers, yearly records it does not, and what the
// MTA spent with each company in each year. The pages, the tool and the HTTP
// answer all read the same view. This is award history, never a list of open bids.

import { readingDay } from "./reading_day.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const MTA_CONTRACTS_CAPABILITY_ID = "mta.contracts.get";
export const MTA_CONTRACTS_CAPABILITY_VERSION = "1.0.0";
export const MTA_CONTRACTS_CAPABILITY_REFERENCE = "mta.contracts.get@1";
export const MTA_CONTRACTS_PROVIDER_ID = "worker-r2.mta-contracts.get";
export const MTA_CONTRACT_ENTRY_SCHEMA = "cityscroll.mta_yearly_contract.v1";
export const MTA_CONTRACTS_LIMITS = Object.freeze({
  textMaximumLength: 200,
  maximumCompanies: 5,
  maximumResults: 10,
  maximumLines: 40,
  maximumLinked: 10,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const MTA_CONTRACTS_AVAILABILITY = Object.freeze(["available", "not_found", "unavailable"]);
export const MTA_ENTRY_KINDS = Object.freeze(["numbered", "number_not_intact", "several_orders", "label_only"]);
export const MTA_CONTRACTS_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "MTA contracts, yearly records and spending from the State's yearly list" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "the same in sentences, with the source" }),
]);

const INPUT_FIELDS = Object.freeze(["company", "words", "contract"]);
const OUTPUT_FIELDS = Object.freeze(["capability_reference", "availability", "asked", "entry", "companies", "results", "coverage", "freshness", "error"]);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const RECORD_ID = /^\d{4}-[0-9a-f]{10}(?:-\d+)?$/;

const plain = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
export const countOf = (value) => Number(value).toLocaleString("en-US");
const many = (value, one, plural = `${one}s`) => `${countOf(value)} ${value === 1 ? one : plural}`;

/** The counts in words. Contracts and yearly records are never one number. */
export function countsText({ contracts, records_without_number: records }) {
  if (!records) return `${many(contracts, "contract")} with a number`;
  if (!contracts) return `${many(records, "yearly record")} without a contract number`;
  return `${many(contracts, "contract")} with a number, and ${many(records, "yearly record")} without one`;
}

export function dollars(value) {
  const whole = Math.round(value);
  return `${whole < 0 ? "-" : ""}$${countOf(Math.abs(whole))}`;
}

const dayName = (date) => {
  const [year, month, day] = date.slice(0, 10).split("-");
  return `${MONTHS[Number(month) - 1]} ${Number(day)}, ${year}`;
};
export const readOn = readingDay;

/** A date as the State published it, with our reading beside it when the year is broken. */
export function publishedDate(line, field) {
  const published = line[field];
  if (!published) return "";
  if (!published.startsWith("00")) return dayName(published);
  const read = line.dates_read_as?.[field];
  return read ? `${published} as published; read as ${read}` : `${published} as published`;
}

// ── Names and addresses ──────────────────────────────────────────────────

/** Case, spacing and punctuation do not count, and "&" is "and". Nothing else joins two names. */
export const mtaCompanyKey = (name) => String(name ?? "").toUpperCase().replaceAll("&", "AND").replace(/[^A-Z0-9]/g, "");
export const mtaCompanySlug = (name) => String(name ?? "").toLowerCase().replaceAll("&", " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** The address of a contract number, or of a yearly record. */
export function mtaEntryId(text) {
  const value = plain(text);
  return RECORD_ID.test(value.toLowerCase()) ? value.toLowerCase() : value.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "");
}
export const mtaEntryPath = (id) => `/mta-contracts/${id}/`;
export const mtaEntryUrl = (id) => `https://cityscroll.org${mtaEntryPath(id)}`;
export const mtaCompanyPath = (name) => `/mta-contracts/companies/${mtaCompanySlug(name)}/`;

const words = (text) => String(text ?? "").toUpperCase().replaceAll("&", " AND ").replace(/['’]/g, "").split(/[^A-Z0-9]+/).filter(Boolean);
const searchable = (text) => ` ${words(text).join(" ")}`;

// ── The list ─────────────────────────────────────────────────────────────

/** The published list and companies, ready to search. The columns stay columns: there are 87,622 entries. */
export function mtaContractIndex(list, companies) {
  if (list?.schema !== "cityscroll.mta_yearly_contract_list.v1" || companies?.schema !== "cityscroll.mta_yearly_contract_companies.v1") {
    throw new TypeError("the MTA contract list has an unexpected shape");
  }
  if (list.read_at !== companies.read_at) throw new TypeError("the MTA contract list and its companies are from two readings");
  if (list.kinds.join() !== MTA_ENTRY_KINDS.join()) throw new TypeError("the MTA contract list has unknown kinds");
  const counts = { contracts: 0, records_without_number: 0 };
  for (const kind of list.columns.kind) counts[kind === 0 ? "contracts" : "records_without_number"] += 1;
  return {
    source: list.source, read_at: list.read_at, fiscal_years: companies.fiscal_years, counts,
    columns: list.columns, more: list.more, descriptions: list.descriptions, companies: companies.companies,
    places: new Map(companies.companies.map(([name], place) => [mtaCompanyKey(name), place])),
    descriptionText: list.descriptions.map(searchable), companyText: companies.companies.map(([name]) => searchable(name)),
  };
}

const coverageOf = (index) => ({ ...index.counts, first_fiscal_year: index.fiscal_years.at(-1), last_fiscal_year: index.fiscal_years[0], companies: index.companies.length });

/** One company's spending. Each year is the sum of "amount expended for fiscal year" over all its rows. */
export function mtaCompanyAt(index, place) {
  const [name, contracts, records, years] = index.companies[place];
  return {
    name, slug: mtaCompanySlug(name), url: `https://cityscroll.org${mtaCompanyPath(name)}`, contracts, records_without_number: records,
    by_year: years.flatMap(([cents, rows], at) => (rows ? [{ fiscal_year: index.fiscal_years[at], spent_usd: cents / 100, rows }] : [])),
  };
}

/** The places of the companies a name finds: the one it spells, or every one that has all its words. */
export function findMtaCompanies(index, name) {
  const exact = index.places.get(mtaCompanyKey(name));
  if (exact !== undefined) return [exact];
  const asked = words(name);
  if (!asked.length) return [];
  return index.companyText.flatMap((text, place) => (asked.every((word) => text.includes(` ${word}`)) ? [place] : []));
}

export function mtaEntryAt(index, at) {
  const { columns, more } = index;
  const id = columns.id[at];
  const kind = MTA_ENTRY_KINDS[columns.kind[at]];
  return {
    id, url: mtaEntryUrl(id), kind, number: kind === "numbered" ? more.numbers[at] ?? id : null,
    company: index.companies[columns.company[at]][0], description: index.descriptions[columns.description[at]],
    first_fiscal_year: columns.first_fiscal_year[at], last_fiscal_year: columns.last_fiscal_year[at],
    contract_amount_usd: columns.contract_amount_usd[at], spent_in_last_year_usd: columns.spent_in_last_year_usd[at],
  };
}

/**
 * The entries that have every word in their description, company or number, for
 * the given companies or for all. Newest year first, then largest contract.
 */
export function findMtaEntries(index, { text = "", companies = null } = {}) {
  const { columns, more } = index;
  const wanted = companies && new Set(companies);
  const asked = words(text).map((word) => {
    const inText = (value) => value.includes(` ${word}`);
    return { word, description: index.descriptionText.map(inText), company: index.companyText.map(inText) };
  });
  const number = /\d/.test(text) && text.length >= 4 ? mtaEntryId(text) : null;
  const found = [];
  const counts = { contracts: 0, records_without_number: 0 };
  for (let at = 0; at < columns.id.length; at += 1) {
    const place = columns.company[at];
    const others = more.companies[at];
    if (wanted && !wanted.has(place) && !others?.some((other) => wanted.has(other))) continue;
    if (asked.length && !(number && columns.kind[at] === 0 && columns.id[at].startsWith(number)) && !asked.every(({ description, company }) => (
      description[columns.description[at]] || company[place] || more.descriptions[at]?.some((other) => description[other]) || others?.some((other) => company[other])
    ))) continue;
    found.push(at);
    counts[columns.kind[at] === 0 ? "contracts" : "records_without_number"] += 1;
  }
  return { found, counts };
}

/** Every contract published under this number: one, or one for each company. */
export function mtaContractsUnder(index, number) {
  const id = mtaEntryId(number);
  if (!id) return [];
  return index.columns.id.flatMap((held, at) => (held === id || (index.more.numbers[at] !== undefined && mtaEntryId(index.more.numbers[at]) === id) ? [at] : []));
}

// ── One entry ────────────────────────────────────────────────────────────

/** One published entry as the bounded block every reader gets. */
export function mtaEntryView(document, { record = null } = {}) {
  if (document?.schema !== MTA_CONTRACT_ENTRY_SCHEMA || !MTA_ENTRY_KINDS.includes(document.kind) || !document.lines?.length) {
    throw new TypeError("MTA contract entry has an unexpected shape");
  }
  const [newest] = document.lines;
  const linked = document.same_number || document.other_years || [];
  return {
    id: document.id, url: mtaEntryUrl(document.id), kind: document.kind, number: document.number,
    company: newest.company, description: newest.description, status: newest.status, type: newest.type, award_process: newest.award_process,
    company_names: [...new Set(document.lines.map((line) => line.company))],
    lines: document.lines.slice(0, MTA_CONTRACTS_LIMITS.maximumLines), line_count: document.lines.length,
    same_number: document.same_number ? linked.slice(0, MTA_CONTRACTS_LIMITS.maximumLinked) : [],
    other_years: document.other_years ? linked.slice(0, MTA_CONTRACTS_LIMITS.maximumLinked) : [],
    note: entryNote(document),
    source: document.source, read_at: document.read_at, record,
  };
}

/** Why a yearly record has no contract number. */
export function entryNote({ kind, number }) {
  if (kind === "number_not_intact") return `Contract number not published intact by the State${number ? ` (it printed ${number})` : " (it is blank)"}.`;
  if (kind === "several_orders") return `The State put several orders on one line ("${number}").`;
  if (kind === "label_only") return `The State printed a label, "${number}", in place of a contract number.`;
  return null;
}

export function entryLead(view) {
  const [newest] = view.lines;
  const spent = `${dollars(newest.spent_in_year_usd ?? 0)} in ${newest.fiscal_year}`;
  if (view.kind !== "numbered") return `The MTA reported spending ${spent} with ${view.company}.`;
  const amount = newest.contract_amount_usd === null ? "" : ` The ${newest.fiscal_year} list puts the contract at ${dollars(newest.contract_amount_usd)}.`;
  const toDate = newest.spent_to_date_usd === null ? "" : `, and ${dollars(newest.spent_to_date_usd)} to date`;
  return `Contract ${view.number} with ${view.company}.${amount} The MTA reported spending ${spent}${toDate}.`;
}

// ── The capability ───────────────────────────────────────────────────────

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const MTA_CONTRACTS_CAPABILITY = deepFreeze({
  id: MTA_CONTRACTS_CAPABILITY_ID,
  version: MTA_CONTRACTS_CAPABILITY_VERSION,
  reference: MTA_CONTRACTS_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-object-read", machineFanOut: "low" },
  bounds: {
    input: { textMaximumLength: MTA_CONTRACTS_LIMITS.textMaximumLength },
    output: {
      maximumCompanies: MTA_CONTRACTS_LIMITS.maximumCompanies,
      maximumResults: MTA_CONTRACTS_LIMITS.maximumResults,
      maximumLines: MTA_CONTRACTS_LIMITS.maximumLines,
      maximumBytes: RESEARCH_STRUCTURED_MAX_BYTES,
    },
  },
  input: {
    schema: "cityscroll.capability.mta_contracts_get.input.v1",
    filters: { company: "a company name, or words from it", words: "words from the description of the work", contract: "a contract number, or the id of a yearly record" },
    limits: MTA_CONTRACTS_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.mta_contracts_get.output.v1",
    fields: OUTPUT_FIELDS,
    availability: MTA_CONTRACTS_AVAILABILITY,
    representations: MTA_CONTRACTS_REPRESENTATIONS,
    recordStates: "numbered entries are contracts; the other kinds are one year's record each, because the State did not publish a usable contract number, and are counted apart; a company's yearly spending adds every row of that year; contract amounts repeat each year and are never added; other_years are leads that match on company, dates, amount and description, not findings; dates printed with a year below 100 stay as published beside our reading",
  },
  provenance: {
    readModel: "mta-yearly-contracts release in the data store",
    identity: "entry.id, made from the State's contract number, or from the row when there is none",
    sourceObservation: "entry.record.url and entry.record.sha256, the published record the answer was read from",
    coverage: "every row of MTA Procurements: Beginning 2018 on New York State Open Data",
  },
  freshness: {
    owner: "mta-yearly-contracts release",
    projection: "freshness.as_of is when the State's list was read; freshness.latest_fiscal_year is the newest year in it",
  },
  provider: {
    id: MTA_CONTRACTS_PROVIDER_ID,
    module: "worker/src/mta_contracts.mjs",
    export: "workerMtaContracts",
    store: "published MTA contract list in the data store",
    readModel: MTA_CONTRACT_ENTRY_SCHEMA,
  },
  examples: [
    { input: { contract: "C3PSC-96-2439" }, output: { availability: "available", company: "NYC FIRE DEPT", latest_fiscal_year: 2025, spent_in_year_usd: 7029.12 } },
    { input: { words: "locomotive spare parts" }, output: { availability: "available", maximumResults: MTA_CONTRACTS_LIMITS.maximumResults } },
  ],
  adapters: [
    {
      id: "worker-http.mta-contracts@1",
      module: "worker/src/mta_contracts.mjs",
      kind: "http-route",
      route: "GET /mta-contracts",
      surface: "MTA contracts since 2018",
      representations: MTA_CONTRACTS_REPRESENTATIONS,
    },
    {
      id: "mcp.get_mta_contracts@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "get_mta_contracts",
      route: "POST /mcp",
      surface: "MCP",
      representations: MTA_CONTRACTS_REPRESENTATIONS,
    },
  ],
});

export function normalizeMtaContractsInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("mta.contracts.get input must be an object");
  for (const field of Object.keys(input)) if (!INPUT_FIELDS.includes(field)) throw new TypeError(`mta.contracts.get does not accept field: ${field}`);
  const asked = {};
  for (const field of INPUT_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null || value === "") { asked[field] = null; continue; }
    const text = plain(value);
    if (typeof value !== "string" || !/[a-z0-9]/i.test(text)) throw new TypeError(`${field} must have letters or digits`);
    if (text.length > MTA_CONTRACTS_LIMITS.textMaximumLength) throw new TypeError(`${field} must be ${MTA_CONTRACTS_LIMITS.textMaximumLength} characters or fewer`);
    asked[field] = text;
  }
  if (!asked.company && !asked.words && !asked.contract) throw new TypeError("give a company, words from the description, or a contract number");
  if (asked.contract && (asked.company || asked.words)) throw new TypeError("a contract number is looked up on its own");
  return asked;
}

export function mtaContractsAnswer(asked, fields) {
  return { capability_reference: MTA_CONTRACTS_CAPABILITY_REFERENCE, asked, entry: null, companies: null, results: null, coverage: null, freshness: null, error: null, ...fields };
}

const dated = (index) => ({ coverage: coverageOf(index), freshness: { as_of: index.read_at, latest_fiscal_year: index.fiscal_years[0], source_url: index.source.url } });

function resultsOf(index, { found, counts }) {
  return { ...counts, items: found.slice(0, MTA_CONTRACTS_LIMITS.maximumResults).map((at) => mtaEntryAt(index, at)) };
}

/** Answers one question from the list. `readEntry(id)` gives one published entry as `{ document, url, sha256 }` or null. */
export async function answerMtaContracts(index, asked, readEntry) {
  const missing = () => mtaContractsAnswer(asked, { ...dated(index), availability: "not_found", error: "not-found" });
  if (asked.contract) {
    const under = mtaContractsUnder(index, asked.contract);
    if (!under.length) return missing();
    if (under.length > 1) {
      return mtaContractsAnswer(asked, { ...dated(index), availability: "available", results: resultsOf(index, { found: under, counts: { contracts: under.length, records_without_number: 0 } }) });
    }
    const id = index.columns.id[under[0]];
    const held = await readEntry(id);
    if (!held) throw new Error(`the list names ${id}, which has no record`);
    return mtaContractsAnswer(asked, { ...dated(index), availability: "available", entry: mtaEntryView(held.document, { record: { url: held.url, sha256: held.sha256 } }) });
  }
  const places = asked.company ? findMtaCompanies(index, asked.company) : null;
  if (places && !places.length) return missing();
  const search = findMtaEntries(index, { text: asked.words || "", companies: places });
  if (!search.found.length) return missing();
  return mtaContractsAnswer(asked, {
    ...dated(index), availability: "available",
    companies: places && { matching: places.length, items: places.slice(0, MTA_CONTRACTS_LIMITS.maximumCompanies).map((place) => mtaCompanyAt(index, place)) },
    results: resultsOf(index, search),
  });
}

export function validateMtaContractsOutput(result, input) {
  const asked = normalizeMtaContractsInput(input);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("mta.contracts.get provider must return an object");
  if (result.capability_reference !== MTA_CONTRACTS_CAPABILITY_REFERENCE) throw new TypeError("mta.contracts.get capability reference drifted");
  if (Object.keys(result).length !== OUTPUT_FIELDS.length || OUTPUT_FIELDS.some((field) => !Object.hasOwn(result, field))) throw new TypeError("mta.contracts.get output fields drifted");
  if (JSON.stringify(result.asked) !== JSON.stringify(asked)) throw new TypeError("mta.contracts.get answered another question");
  const { availability, entry, results, companies } = result;
  if (!MTA_CONTRACTS_AVAILABILITY.includes(availability)) throw new TypeError("mta.contracts.get availability is invalid");
  if ((availability === "available") !== Boolean(entry || results) || (entry && results) || (companies && !results)) throw new TypeError("mta.contracts.get availability is inconsistent");
  if (result.error !== ({ not_found: "not-found", unavailable: "unavailable" }[availability] ?? null)) throw new TypeError("mta.contracts.get error is inconsistent");
  if (entry && !/^[0-9a-f]{64}$/.test(String(entry.record?.sha256))) throw new TypeError("mta.contracts.get entry names no record");
  if (results && (results.items.length > MTA_CONTRACTS_LIMITS.maximumResults || results.contracts + results.records_without_number < results.items.length)) throw new TypeError("mta.contracts.get results are invalid");
  if (companies && (companies.items.length > MTA_CONTRACTS_LIMITS.maximumCompanies || companies.matching < companies.items.length)) throw new TypeError("mta.contracts.get companies are invalid");
  if (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES) throw new TypeError("mta.contracts.get output exceeds the research response budget");
  return result;
}

export async function executeMtaContracts(provider, input) {
  const asked = normalizeMtaContractsInput(input);
  if (!provider || provider.capabilityReference !== MTA_CONTRACTS_CAPABILITY_REFERENCE
      || provider.providerId !== MTA_CONTRACTS_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("mta.contracts.get requires the registered explicit provider");
  }
  return validateMtaContractsOutput(await provider.execute(asked), input);
}

// ── In words ─────────────────────────────────────────────────────────────

const yearsOf = (item) => (item.first_fiscal_year === item.last_fiscal_year ? String(item.last_fiscal_year) : `${item.first_fiscal_year} to ${item.last_fiscal_year}`);
const HISTORY = "This is award history from the State's yearly list, not open bids. The list does not say which MTA agency holds a contract.";

export function resultText(item) {
  const what = item.kind === "numbered" ? `contract ${item.number}` : "yearly record, no contract number";
  const amount = item.contract_amount_usd === null ? "" : `, ${dollars(item.contract_amount_usd)}`;
  return `${item.description}. ${item.company}, ${what}, ${yearsOf(item)}${amount}. Spent in ${item.last_fiscal_year}: ${dollars(item.spent_in_last_year_usd)}.`;
}

function lineText(line) {
  return [
    `${line.fiscal_year}: spent ${dollars(line.spent_in_year_usd ?? 0)}`,
    line.spent_to_date_usd === null ? "" : `${dollars(line.spent_to_date_usd)} to date`,
    line.contract_amount_usd === null ? "" : `contract amount ${dollars(line.contract_amount_usd)}`,
    line.bids_received === null ? "" : many(line.bids_received, "bid"),
  ].filter(Boolean).join(", ");
}

function entryText(view) {
  const [newest] = view.lines;
  const dates = [["Awarded", "award_date"], ["Began", "begin_date"], ["Ends", "end_date"]].map(([label, field]) => [label, publishedDate(newest, field)]).filter(([, text]) => text);
  return [
    `${view.description}. ${entryLead(view)}`, view.note,
    "Each year in the list, newest first:", ...view.lines.map((line) => `- ${lineText(line)}`),
    `${view.award_process}. ${view.type}. ${view.status}.`,
    ...(dates.length ? [`${dates.map(([label, text]) => `${label}: ${text}`).join(". ")}.`] : []),
    ...(view.same_number.length ? [`The State reports the same number for another company: ${view.same_number.map((other) => `${other.company} (${mtaEntryUrl(other.id)})`).join("; ")}.`] : []),
    ...(view.other_years.length ? [`Other years' records that match on company, dates, amount and description, which may be the same contract: ${view.other_years.map((other) => `${other.fiscal_year} (${mtaEntryUrl(other.id)})`).join("; ")}.`] : []),
    `Page: ${view.url}`, `Source: ${view.source.name}, ${view.source.url}, read ${readingDay(view.read_at)}. ${HISTORY}`,
  ].filter(Boolean).join("\n");
}

export function formatMtaContractsText(result) {
  if (result.availability === "unavailable") return "The MTA contract list is unavailable right now.";
  const asked = Object.values(result.asked).filter(Boolean).map((text) => `"${text}"`).join(" and ");
  const { coverage, freshness } = result;
  if (result.availability === "not_found") {
    return `Nothing in the State's list of MTA contracts, ${coverage.first_fiscal_year} to ${coverage.last_fiscal_year}, matches ${asked}. Try fewer words, or another spelling of the company.`;
  }
  if (result.entry) return entryText(result.entry);
  const { results, companies } = result;
  const lines = [`${countsText(results)} match ${asked}${results.contracts + results.records_without_number > results.items.length ? `. The newest and largest ${results.items.length} are listed` : ""}.`];
  if (companies) {
    lines.push(companies.matching > 1 ? `${countOf(companies.matching)} company names match. Each spelling is its own; they are not added together.${companies.matching > companies.items.length ? ` These ${companies.items.length} were paid the most.` : ""}` : "What the MTA reported spending each year:");
    for (const company of companies.items) lines.push(`- ${company.name} (${countsText(company)}): ${company.by_year.map((year) => `${year.fiscal_year}: ${dollars(year.spent_usd)}`).join("; ")}. ${company.url}`);
  }
  lines.push(...results.items.map((item, at) => `${at + 1}. ${resultText(item)} ${item.url}`));
  lines.push(`Source: New York State Open Data, ${freshness.source_url}, read ${readingDay(freshness.as_of)}. ${HISTORY}`);
  return lines.join("\n");
}
