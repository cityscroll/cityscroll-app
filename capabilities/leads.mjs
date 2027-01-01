import { PROCUREMENT_OVERSIGHT_PAGE_SLUGS } from "./procurement_oversight.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const LEADS_VERSION = 1;
export const LEADS_SCHEMA = `cityscroll.leads.v${LEADS_VERSION}`;
export const LEADS_URL = "data/leads.json";
export const LEADS_MAX_RESPONSE_BYTES = RESEARCH_STRUCTURED_MAX_BYTES;
export const LEADS_OVERVIEW_MAX_BYTES = 96 * 1024;

export const LEAD_RECORD_KINDS = Object.freeze([
  "Notices", "Contracts", "Payments", "Land", "Buildings", "Nonprofit filings", "Lobbying", "People",
]);
export const LEAD_MISMATCH_KINDS = Object.freeze([
  "Dates out of order", "Amounts differ", "Same name on both sides",
  "Missing where expected", "Bunched at a limit", "Same place, two stories",
]);
export const LEAD_MATCH_STATUSES = Object.freeze(["accepted", "candidate", "contradicted", "shared_name"]);

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const FIGURE_NAME = /^[a-z][a-z0-9_]*$/iu;
const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/giu;
const CIVIL_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const CASE_FILE = /^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/iu;
const SHA256 = /^[a-f0-9]{64}$/u;
const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });
const OVERSIGHT_ID_BY_SLUG = new Map(
  Object.entries(PROCUREMENT_OVERSIGHT_PAGE_SLUGS).map(([id, slug]) => [slug, id]),
);

const LEAD_FIELDS = [
  "slug", "title_template", "figures", "count", "out_of", "out_of_label", "parts", "record_kinds",
  "mismatch_kind", "what_was_read", "ordinary_explanations", "does_not_show", "would_settle_it",
  "receipts", "cases", "narratives",
];
const OPTIONAL_LEAD_FIELDS = ["status_counts", "rule", "oversight_indicator"];

function requireValid(condition, field, reason = "is invalid") {
  if (!condition) throw new TypeError(`leads read model ${field} ${reason}`);
}

function isObject(value) {
  return value !== null && typeof value === "object"
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function checkFields(value, field, required, optional = []) {
  requireValid(isObject(value), field, "must be an object");
  for (const key of required) requireValid(Object.hasOwn(value, key), `${field}.${key}`, "is required");
  for (const key of Object.keys(value)) {
    requireValid(required.includes(key) || optional.includes(key), `${field}.${key}`, "is not declared");
  }
}

const isText = (value) => typeof value === "string" && value.trim().length > 0;
const isSlug = (value) => isText(value) && SLUG.test(value);
const isFigure = (value) => Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
const isAmount = (value) => isFigure(value) && value >= 0;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function isCivilDay(value) {
  if (!isText(value) || !CIVIL_DAY.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isWebUrl(value) {
  if (!isText(value) || !/^https?:\/\/[^\s\\]+$/iu.test(value) || !URL.canParse(value)) return false;
  const { username, password } = new URL(value);
  return !username && !password;
}

function sameList(value, declared) {
  return Array.isArray(value) && value.length === declared.length
    && declared.every((item, index) => value[index] === item);
}

function isList(value, itemIsValid) {
  return Array.isArray(value) && Array.from(value).every(itemIsValid);
}

function checkTemplate(text, figures, field) {
  requireValid(isText(text), field, "must be text");
  for (const [, name] of text.matchAll(PLACEHOLDER)) {
    requireValid(Object.hasOwn(figures, name), field, `uses an undeclared figure {${name}}`);
  }
  requireValid(!/[{}\p{N}]/u.test(text.replace(PLACEHOLDER, "")), field, "must use placeholders for figures");
}

// Compare the base-ten values in the file exactly. Binary addition would
// reject a valid partition such as 0.1 + 0.2 = 0.3.
function accountsForWhole(parts, whole) {
  const decimals = [whole, ...parts.map(({ value }) => value)].map((value) => {
    const [decimal, exponent = "0"] = String(value).split("e");
    const [integer, fraction = ""] = decimal.split(".");
    return { coefficient: BigInt(integer + fraction), power: Number(exponent) - fraction.length };
  });
  const base = decimals.reduce((smallest, { power }) => Math.min(smallest, power), 0);
  const [total, ...values] = decimals.map(({ coefficient, power }) => coefficient * 10n ** BigInt(power - base));
  return values.reduce((sum, value) => sum + value, 0n) === total;
}

function checkFigures(lead, field) {
  requireValid(isObject(lead.figures), `${field}.figures`, "must be an object");
  for (const [name, figure] of Object.entries(lead.figures)) {
    const path = `${field}.figures.${name}`;
    requireValid(FIGURE_NAME.test(name), path, "has an invalid figure name");
    checkFields(figure, path, ["value", "unit"]);
    requireValid(isFigure(figure.value) && isText(figure.unit), path, "must have a number and a unit");
  }
  for (const name of ["count", "out_of"]) {
    if (Object.hasOwn(lead.figures, name)) {
      requireValid(lead.figures[name].value === lead[name], `${field}.figures.${name}`, `must agree with ${name}`);
    }
  }
}

function checkEvidence(lead, field) {
  requireValid(Array.isArray(lead.what_was_read) && lead.what_was_read.length > 0, `${field}.what_was_read`);
  for (const reading of lead.what_was_read) {
    const path = `${field}.what_was_read`;
    checkFields(reading, path, ["source", "publisher", "url", "read_on"]);
    requireValid(isText(reading.source) && isText(reading.publisher), path, "must name the source and publisher");
    requireValid(isWebUrl(reading.url), `${path}.url`);
    requireValid(isCivilDay(reading.read_on), `${path}.read_on`);
  }
  if (Object.hasOwn(lead, "rule")) {
    const path = `${field}.rule`;
    checkFields(lead.rule, path, ["citation", "text", "url"]);
    requireValid(isText(lead.rule.citation) && isWebUrl(lead.rule.url), path, "must cite and link the rule");
    checkTemplate(lead.rule.text, lead.figures, `${path}.text`);
  }

  requireValid(Array.isArray(lead.receipts) && lead.receipts.length > 0, `${field}.receipts`);
  for (const receipt of lead.receipts) {
    const path = `${field}.receipts`;
    checkFields(receipt, path, ["schema", "sha256"]);
    requireValid(isText(receipt.schema) && isText(receipt.sha256) && SHA256.test(receipt.sha256), path, "must name a schema and SHA-256 digest");
  }

  const { cases } = lead;
  checkFields(cases, `${field}.cases`, ["available", "count", "file"]);
  requireValid(typeof cases.available === "boolean", `${field}.cases.available`);
  requireValid(isCount(cases.count) || (!cases.available && cases.count === null), `${field}.cases.count`);
  requireValid(
    cases.available ? isText(cases.file) && CASE_FILE.test(cases.file) : cases.file === null,
    `${field}.cases.file`,
  );
}

function checkLead(lead, slug) {
  const field = `lead ${slug}`;
  checkFields(lead, field, LEAD_FIELDS, OPTIONAL_LEAD_FIELDS);
  requireValid(isSlug(slug) && lead.slug === slug, `${field}.slug`, "must match the map key");
  requireValid(isAmount(lead.count) && isAmount(lead.out_of) && lead.count <= lead.out_of, `${field}.count or out_of`);
  checkFigures(lead, field);
  checkTemplate(lead.title_template, lead.figures, `${field}.title_template`);
  checkTemplate(lead.out_of_label, lead.figures, `${field}.out_of_label`);

  requireValid(Array.isArray(lead.parts) && lead.parts.length > 0, `${field}.parts`);
  for (const part of lead.parts) {
    const path = `${field}.parts`;
    checkFields(part, path, ["label", "value", "tone"]);
    requireValid(isAmount(part.value) && isText(part.tone), path);
    checkTemplate(part.label, lead.figures, `${path}.label`);
  }
  requireValid(accountsForWhole(lead.parts, lead.out_of), `${field}.parts`, "must add up to out_of");

  requireValid(isList(lead.record_kinds, (kind) => LEAD_RECORD_KINDS.includes(kind))
    && lead.record_kinds.length === 2, `${field}.record_kinds`, "must name two declared kinds");
  requireValid(LEAD_MISMATCH_KINDS.includes(lead.mismatch_kind), `${field}.mismatch_kind`);
  if (lead.mismatch_kind === "Same name on both sides" || Object.hasOwn(lead, "status_counts")) {
    const path = `${field}.status_counts`;
    checkFields(lead.status_counts, path, LEAD_MATCH_STATUSES);
    for (const status of LEAD_MATCH_STATUSES) {
      requireValid(isCount(lead.status_counts[status]), `${path}.${status}`, "must be a labelled count");
    }
  }

  for (const name of ["ordinary_explanations", "does_not_show", "would_settle_it"]) {
    requireValid(Array.isArray(lead[name]) && lead[name].length > 0, `${field}.${name}`);
    for (const text of lead[name]) checkTemplate(text, lead.figures, `${field}.${name}`);
  }
  checkEvidence(lead, field);

  const oversightId = OVERSIGHT_ID_BY_SLUG.get(slug);
  if (oversightId || Object.hasOwn(lead, "oversight_indicator")) {
    requireValid(Boolean(oversightId) && lead.oversight_indicator === oversightId,
      `${field}.oversight_indicator`, "must use the indicator's published slug");
  }
  requireValid(isList(lead.narratives, isText), `${field}.narratives`, "must list narrative ids");
}

/** Refuse the whole publication if any lead or crossing is malformed. */
export function validateLeadsDocument(document) {
  checkFields(document, "document", ["schema", "generated_at", "record_kinds", "mismatch_kinds", "crossings_planned", "leads"]);
  requireValid(document.schema === LEADS_SCHEMA, "schema", "is not recognized");
  requireValid(isCivilDay(document.generated_at), "generated_at", "must be a civil day");
  requireValid(sameList(document.record_kinds, LEAD_RECORD_KINDS), "record_kinds", "must match the declared kinds");
  requireValid(sameList(document.mismatch_kinds, LEAD_MISMATCH_KINDS), "mismatch_kinds", "must match the declared kinds");

  const crossings = new Set();
  requireValid(Array.isArray(document.crossings_planned), "crossings_planned");
  for (const crossing of document.crossings_planned) {
    checkFields(crossing, "crossings_planned entry", ["a", "b", "label", "would_show"]);
    requireValid(LEAD_RECORD_KINDS.includes(crossing.a) && LEAD_RECORD_KINDS.includes(crossing.b), "crossings_planned record kinds");
    const key = [crossing.a, crossing.b].sort().join("|");
    requireValid(!crossings.has(key), "crossings_planned", "repeats a pair");
    crossings.add(key);
    checkTemplate(crossing.label, {}, "crossings_planned.label");
    checkTemplate(crossing.would_show, {}, "crossings_planned.would_show");
  }

  requireValid(isObject(document.leads), "leads", "must be keyed by slug");
  for (const [slug, lead] of Object.entries(document.leads)) checkLead(lead, slug);
  return document;
}

/**
 * Leads whose case rows are refreshed with the daily case files.
 * A disagreement between the lead figure and the latest case-file count
 * does not hide the list. The page says both numbers.
 */
export const DAILY_LEAD_CASE_SLUGS = Object.freeze([
  "contracted-housing-hazard-violations",
  "contracted-site-in-aep",
  "holding-entity-violation-concentration",
  "pending-contract-value-jump",
  "leased-with-hazard-violations",
  "paid-while-ordered-vacated",
]);

/** A published slug is permanent. Existing oversight leads keep the same slug. */
export function leadPageUrl(slug) {
  requireValid(isSlug(slug), "slug");
  return `https://cityscroll.org/leads/${slug}`;
}

function renderText(text, figures) {
  return text.replace(PLACEHOLDER, (_, name) => FORMAT_NUMBER.format(figures[name].value));
}

function projectSummary(lead) {
  const {
    slug, title_template, figures, count, out_of, out_of_label, record_kinds, mismatch_kind,
    status_counts, what_was_read, ordinary_explanations,
  } = lead;
  return {
    slug, title_template, title: renderText(title_template, figures), page_url: leadPageUrl(slug),
    figures, count, out_of, out_of_label: renderText(out_of_label, figures), record_kinds, mismatch_kind,
    ...(status_counts && { status_counts }),
    what_was_read,
    ordinary_explanations: ordinary_explanations.map((text) => renderText(text, figures)),
  };
}

function boundedCopy(result, maxBytes = LEADS_MAX_RESPONSE_BYTES) {
  if (researchResponseBytes(result) > maxBytes) {
    throw new RangeError("leads response exceeds the research response budget");
  }
  return structuredClone(result);
}

/** The crossing directory and its cards, in publication order. */
export function projectLeadsOverview(document) {
  const { leads, ...directory } = validateLeadsDocument(document);
  return boundedCopy({
    ...directory,
    leads: Object.fromEntries(Object.entries(leads).map(([slug, lead]) => [slug, projectSummary(lead)])),
  }, LEADS_OVERVIEW_MAX_BYTES);
}

/** One lead with the denominator breakdown and evidence, or null for an absent slug. */
export function projectLeadDetail(document, slug) {
  requireValid(isSlug(slug), "slug");
  validateLeadsDocument(document);
  if (!Object.hasOwn(document.leads, slug)) return null;

  const lead = document.leads[slug];
  const {
    figures, parts, rule, does_not_show, would_settle_it, receipts, cases, oversight_indicator, narratives,
  } = lead;
  return boundedCopy({
    schema: document.schema,
    generated_at: document.generated_at,
    ...projectSummary(lead),
    parts: parts.map((part) => ({ ...part, label: renderText(part.label, figures) })),
    ...(rule && { rule: { ...rule, text: renderText(rule.text, figures) } }),
    does_not_show: does_not_show.map((text) => renderText(text, figures)),
    would_settle_it: would_settle_it.map((text) => renderText(text, figures)),
    receipts,
    cases,
    ...(oversight_indicator && { oversight_indicator }),
    narratives,
  });
}

// ---------------------------------------------------------------------------
// The three registered reads: the list of leads, one lead, and the cases
// behind a lead. The first two read the committed lead file. The third reads
// the published case files. None of them computes a figure.

export const LEADS_LIST_CAPABILITY_ID = "leads.list";
export const LEADS_LIST_CAPABILITY_VERSION = "1.0.0";
export const LEADS_LIST_CAPABILITY_REFERENCE = "leads.list@1";
export const LEADS_LIST_PROVIDER_ID = "worker-bundle.leads.list";
export const LEAD_GET_CAPABILITY_ID = "leads.get";
export const LEAD_GET_CAPABILITY_VERSION = "1.0.0";
export const LEAD_GET_CAPABILITY_REFERENCE = "leads.get@1";
export const LEAD_GET_PROVIDER_ID = "worker-bundle.leads.get";
export const LEAD_CASES_CAPABILITY_ID = "leads.cases.get";
export const LEAD_CASES_CAPABILITY_VERSION = "1.0.0";
export const LEAD_CASES_CAPABILITY_REFERENCE = "leads.cases.get@1";
export const LEAD_CASES_PROVIDER_ID = "worker-r2.leads.cases.get";

export const LEADS_LIMITS = Object.freeze({
  minimum: 1,
  maximum: 20,
  default: 10,
  offsetMaximum: 1000,
  filterMaximumLength: 80,
  slugMaximumLength: 120,
  caseIdMaximumLength: 120,
  casePageSize: 25,
  casePageMaximum: 100_000,
});
export const LEADS_AVAILABILITY = Object.freeze(["complete", "not_found", "unavailable"]);
export const LEADS_API_ORIGIN = "https://api.cityscroll.org";
// The case files are one published dataset in the data store, named by its folder as the other datasets there are.
export const LEAD_CASES_DATA_PREFIX = "data/leads/";
export const LEAD_CASES_INDEX_PATH = `${LEAD_CASES_DATA_PREFIX}index.json`;
export const LEAD_CASES_INDEX_SCHEMA = "cityscroll.lead_cases_index.v1";
export const LEAD_CASE_PAGE_SCHEMA = "cityscroll.lead_case_page.v1";
export const LEAD_CASE_SCHEMA = "cityscroll.lead_case.v1";
export const LEAD_CASE_GROUP_SCHEMA = "cityscroll.lead_case_group.v1";
/** A case is published under one of these. A contradicted or shared-name row is counted in the lead and is never a case. */
export const LEAD_CASE_LABELS = Object.freeze(["accepted", "candidate"]);

/** Said in every answer. */
export const LEAD_NOT_A_FINDING = "A lead is a reason to look: a count of public records that disagree with each other or with a rule. It is not a finding about a person, a vendor, an owner or an agency.";
export const LEAD_LABEL_MEANINGS = Object.freeze({
  accepted: "The study's own rule accepted the row, or the dates are as the record prints them. Nothing was confirmed with an agency.",
  candidate: "Two records share a name or a reading of the text, and no identifier. It is not a confirmed match.",
  contradicted: "Another published fact speaks against the match. The row is counted in the lead and is never shown as a case.",
  shared_name: "The same name stands for more than one party. The row is counted in the lead and is never shown as a case.",
});
export const LEAD_CASES_UNPUBLISHED_REASON = "no case files are published for this lead";

export const LEADS_LIST_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "leads in publication order, each with its count, the whole it is out of, its labels, what it does not show and its address" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one line for each lead, then how many match and how to read the next page" }),
]);
export const LEAD_GET_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "one lead with the parts of its whole, its labels, the rule when one applies, what was read and what the count does not show" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "the lead's sentence, its whole, its ordinary explanations and what it does not show" }),
]);
export const LEAD_CASES_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "one page of a lead's published cases, or one case in full, with the lead it belongs to" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one line for each case, or the two sides of one case, with its label" }),
]);

const CASE_ID = /^(?:crol-\d+|pin-[A-Z0-9]+|bbl-\d{10}|po-[A-Z0-9]+)(?:--(?:crol-\d+|pin-[A-Z0-9]+|bbl-\d{10}|po-[A-Z0-9]+))?$/u;
const PAGE_PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/gu;
// The connector adds the dates of the answer after a page is fitted, so a page leaves room for them.
const LIST_MAX_BYTES = LEADS_MAX_RESPONSE_BYTES - 2 * 1024;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

const LEADS_PROVENANCE = Object.freeze({
  identity: "the lead's slug, which is permanent, and its address",
  sourceObservation: "what_was_read: each source with its publisher, its address and the day it was read",
  coverage: "out_of: the whole the count is part of, with does_not_show stating what the count leaves open",
});
const LEADS_FRESHNESS = Object.freeze({ owner: "committed lead file, replaced when a study is counted again", projection: "generated_at, and read_on for each source" });

export const LEADS_LIST_CAPABILITY = deepFreeze({
  id: LEADS_LIST_CAPABILITY_ID,
  version: LEADS_LIST_CAPABILITY_VERSION,
  reference: LEADS_LIST_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-materialized-read", machineFanOut: "none" },
  bounds: { input: LEADS_LIMITS, output: { maximumResults: LEADS_LIMITS.maximum, maximumBytes: LEADS_MAX_RESPONSE_BYTES } },
  input: {
    schema: "cityscroll.capability.leads_list.input.v1",
    filters: "cross, the two kinds of record a lead reads together, and mismatch, the kind of disagreement",
    pagination: "offset into the matching leads, in publication order",
    limits: LEADS_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.leads_list.output.v1",
    fields: ["capability_reference", "availability", "request", "note", "generated_at", "label_meanings", "record_kinds", "mismatch_kinds", "crossings", "crossings_planned", "matched", "leads", "next_offset", "error"],
    availability: LEADS_AVAILABILITY,
    representations: LEADS_LIST_REPRESENTATIONS,
    recordStates: "every count is the published one; labels is null where the study labels no row, and is never zero-filled; a planned crossing holds no count",
  },
  provenance: LEADS_PROVENANCE,
  freshness: LEADS_FRESHNESS,
  provider: {
    id: LEADS_LIST_PROVIDER_ID,
    module: "worker/src/leads.mjs",
    export: "workerLeadsList",
    store: "committed lead file",
    readModel: LEADS_SCHEMA,
  },
  examples: [
    { input: {}, output: { availability: "complete" } },
    { input: { cross: "Notices,Contracts", mismatch: "Dates out of order" }, output: { availability: "complete" } },
  ],
  adapters: [
    { id: "worker-http.leads@1", module: "worker/src/leads.mjs", kind: "http-route", route: "GET /leads", surface: "Leads", representations: LEADS_LIST_REPRESENTATIONS },
    { id: "mcp.list_leads@1", module: "worker/src/mcp.mjs", kind: "mcp-tool", tool: "list_leads", route: "POST /mcp", surface: "MCP", representations: LEADS_LIST_REPRESENTATIONS },
  ],
});

export const LEAD_GET_CAPABILITY = deepFreeze({
  id: LEAD_GET_CAPABILITY_ID,
  version: LEAD_GET_CAPABILITY_VERSION,
  reference: LEAD_GET_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-materialized-read", machineFanOut: "none" },
  bounds: { input: LEADS_LIMITS, output: { maximumResults: 1, maximumBytes: LEADS_MAX_RESPONSE_BYTES } },
  input: {
    schema: "cityscroll.capability.leads_get.input.v1",
    filters: "slug, the last part of the lead's address",
    pagination: "none",
    limits: LEADS_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.leads_get.output.v1",
    fields: ["capability_reference", "availability", "request", "note", "label_meanings", "lead", "error"],
    availability: LEADS_AVAILABILITY,
    representations: LEAD_GET_REPRESENTATIONS,
    recordStates: "the parts add up to out_of; labels is null where the study labels no row; cases says whether case files were published when the lead file was written",
  },
  provenance: LEADS_PROVENANCE,
  freshness: LEADS_FRESHNESS,
  provider: {
    id: LEAD_GET_PROVIDER_ID,
    module: "worker/src/leads.mjs",
    export: "workerLeadGet",
    store: "committed lead file",
    readModel: LEADS_SCHEMA,
  },
  examples: [
    { input: { slug: "comment-under-7-days" }, output: { availability: "complete" } },
    { input: { slug: "no-such-lead" }, output: { availability: "not_found" } },
  ],
  adapters: [
    { id: "worker-http.lead@1", module: "worker/src/leads.mjs", kind: "http-route", route: "GET /leads/{slug}", surface: "One lead", representations: LEAD_GET_REPRESENTATIONS },
    { id: "mcp.get_lead@1", module: "worker/src/mcp.mjs", kind: "mcp-tool", tool: "get_lead", route: "POST /mcp", surface: "MCP", representations: LEAD_GET_REPRESENTATIONS },
  ],
});

export const LEAD_CASES_CAPABILITY = deepFreeze({
  id: LEAD_CASES_CAPABILITY_ID,
  version: LEAD_CASES_CAPABILITY_VERSION,
  reference: LEAD_CASES_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-materialized-read", machineFanOut: "one-index-and-one-file" },
  bounds: { input: LEADS_LIMITS, output: { maximumResults: LEADS_LIMITS.casePageSize, maximumBytes: LEADS_MAX_RESPONSE_BYTES } },
  input: {
    schema: "cityscroll.capability.leads_cases_get.input.v1",
    filters: "id, for one case in full, or lead, for the cases of one lead",
    pagination: "page, from 1, of the lead's cases, newest first",
    limits: LEADS_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.leads_cases_get.output.v1",
    fields: ["capability_reference", "availability", "request", "note", "label_meanings", "available", "reason", "lead", "input_sha256", "input_path", "published", "case_count", "page", "pages", "page_size", "order", "read_on", "cases", "case", "rows_withheld", "next_page", "error"],
    availability: LEADS_AVAILABILITY,
    representations: LEAD_CASES_REPRESENTATIONS,
    recordStates: "a lead without published cases answers available false with the reason, and cases is null, never an empty list; a row labelled contradicted or shared_name is never returned; case_count is null where nothing was counted",
  },
  provenance: {
    identity: "the case id, built from public identifiers only",
    sourceObservation: "input_sha256, the SHA-256 of the case index that was read, and each side's own record address with the day it was read",
    coverage: "lead: the whole the lead is out of, its labels and what it does not show",
  },
  freshness: { owner: "published case files, written again each day the source is read", projection: "published.generated_at and read_on" },
  provider: {
    id: LEAD_CASES_PROVIDER_ID,
    module: "worker/src/leads.mjs",
    export: "workerLeadCases",
    store: "published data store (R2)",
    readModel: LEAD_CASES_INDEX_SCHEMA,
  },
  examples: [
    { input: { lead: "short-deadlines", page: 1 }, output: { availability: "complete" } },
    { input: { id: "crol-20261204022" }, output: { availability: "complete" } },
  ],
  adapters: [
    { id: "worker-http.lead-cases@1", module: "worker/src/leads.mjs", kind: "http-route", route: "GET /leads/{slug}/cases", surface: "Cases of one lead", representations: LEAD_CASES_REPRESENTATIONS },
    { id: "worker-http.case@1", module: "worker/src/leads.mjs", kind: "http-route", route: "GET /cases/{id}", surface: "One case", representations: LEAD_CASES_REPRESENTATIONS },
    { id: "mcp.get_case@1", module: "worker/src/mcp.mjs", kind: "mcp-tool", tool: "get_case", route: "POST /mcp", surface: "MCP", representations: LEAD_CASES_REPRESENTATIONS },
  ],
});

const kindKey = (value) => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");

function declaredKind(value, declared, field) {
  const key = kindKey(value);
  const found = declared.find((kind) => kindKey(kind) === key);
  if (!found) throw new TypeError(`${field} must be one of: ${declared.join("; ")}`);
  return found;
}

function wholeNumber(value, field, minimum, maximum, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new TypeError(`${field} must be a whole number from ${minimum} to ${maximum}`);
  }
  return number;
}

function onlyFields(input, allowed, tool) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError(`${tool} takes an object`);
  const unknown = Object.keys(input).find((field) => !allowed.includes(field));
  if (unknown) throw new TypeError(`${tool} does not accept field: ${unknown}. Use ${allowed.join(", ")}`);
}

/** `cross` is two record kinds, in either order: "Notices,Contracts". `mismatch` is one mismatch kind. Either may be given in lower case with hyphens. */
export function normalizeLeadsListInput(input = {}) {
  onlyFields(input, ["cross", "mismatch", "limit", "offset"], "list_leads");
  const request = { cross: null, mismatch: null, limit: wholeNumber(input.limit, "limit", LEADS_LIMITS.minimum, LEADS_LIMITS.maximum, LEADS_LIMITS.default), offset: wholeNumber(input.offset, "offset", 0, LEADS_LIMITS.offsetMaximum, 0) };
  if (input.cross !== undefined && input.cross !== null && input.cross !== "") {
    const names = Array.isArray(input.cross) ? input.cross : String(input.cross).split(",");
    if (names.length !== 2) throw new TypeError(`cross must name two record kinds separated by a comma, from: ${LEAD_RECORD_KINDS.join("; ")}`);
    request.cross = names.map((name) => declaredKind(name, LEAD_RECORD_KINDS, "cross"));
  }
  if (input.mismatch !== undefined && input.mismatch !== null && input.mismatch !== "") {
    request.mismatch = declaredKind(input.mismatch, LEAD_MISMATCH_KINDS, "mismatch");
  }
  return request;
}

const samePair = ([a, b], [c, d]) => (a === c && b === d) || (a === d && b === c);

/** What every answer about a lead carries: the whole, the labels, what the count does not show and the address. */
function leadContext(lead) {
  const { slug, title_template, figures, count, out_of, out_of_label, record_kinds, mismatch_kind, status_counts, does_not_show } = lead;
  return {
    slug,
    title: renderText(title_template, figures),
    page_url: leadPageUrl(slug),
    count,
    out_of,
    out_of_label: renderText(out_of_label, figures),
    record_kinds,
    mismatch_kind,
    labels: status_counts ?? null,
    does_not_show: does_not_show.map((text) => renderText(text, figures)),
  };
}

function listRow(lead) {
  const { figures, what_was_read, ordinary_explanations, cases } = lead;
  return {
    ...leadContext(lead),
    ordinary_explanations: ordinary_explanations.map((text) => renderText(text, figures)),
    what_was_read,
    cases_published: cases.available,
  };
}

/** One page of leads in publication order, with the grid of crossings they stand on. */
export function listLeads(document, input = {}) {
  const request = normalizeLeadsListInput(input);
  validateLeadsDocument(document);
  const all = Object.values(document.leads);
  const matching = all.filter((lead) => (!request.cross || samePair(lead.record_kinds, request.cross))
    && (!request.mismatch || lead.mismatch_kind === request.mismatch));
  const counted = new Map();
  for (const { record_kinds: kinds } of all) {
    const key = [...kinds].sort().join("|");
    counted.set(key, { record_kinds: counted.get(key)?.record_kinds ?? [...kinds], leads: (counted.get(key)?.leads ?? 0) + 1 });
  }
  const crossings = [...counted.values()];
  const rows = matching.slice(request.offset, request.offset + request.limit).map(listRow);
  const page = (leads) => {
    const end = request.offset + leads.length;
    return {
      capability_reference: LEADS_LIST_CAPABILITY_REFERENCE,
      availability: "complete",
      request,
      note: LEAD_NOT_A_FINDING,
      generated_at: document.generated_at,
      label_meanings: LEAD_LABEL_MEANINGS,
      record_kinds: document.record_kinds,
      mismatch_kinds: document.mismatch_kinds,
      crossings,
      crossings_planned: document.crossings_planned,
      matched: matching.length,
      leads,
      next_offset: end < matching.length ? end : null,
      error: null,
    };
  };
  // A page limit is a ceiling. A page that is too long gives fewer leads and says where the next one starts.
  while (rows.length > 1 && researchResponseBytes(page(rows)) > LIST_MAX_BYTES) rows.pop();
  return boundedCopy(page(rows));
}

export function normalizeLeadGetInput(input = {}) {
  onlyFields(input, ["slug"], "get_lead");
  const slug = typeof input.slug === "string" ? input.slug.trim() : "";
  if (!slug) throw new TypeError("slug is required: the last part of a lead's address, for example short-deadlines. list_leads gives every slug.");
  if (slug.length > LEADS_LIMITS.slugMaximumLength || !isSlug(slug)) throw new TypeError("slug must be lower-case words joined by hyphens");
  return { slug };
}

/** One lead in full, or `not_found`. */
export function getLead(document, input = {}) {
  const request = normalizeLeadGetInput(input);
  const detail = projectLeadDetail(document, request.slug);
  const answer = { capability_reference: LEAD_GET_CAPABILITY_REFERENCE, request, note: LEAD_NOT_A_FINDING, label_meanings: LEAD_LABEL_MEANINGS };
  if (!detail) {
    return { ...answer, availability: "not_found", lead: null, error: `No lead has the slug ${request.slug}. list_leads gives every slug.` };
  }
  const { labels } = leadContext(document.leads[request.slug]);
  return boundedCopy({
    ...answer,
    availability: "complete",
    lead: { ...detail, labels, cases_url: `${LEADS_API_ORIGIN}/leads/${request.slug}/cases` },
    error: null,
  });
}

/** One of `id`, for a case in full, or `lead`, for a page of a lead's cases. */
export function normalizeLeadCasesInput(input = {}) {
  onlyFields(input, ["id", "lead", "page"], "get_case");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const lead = typeof input.lead === "string" ? input.lead.trim() : "";
  if (Boolean(id) === Boolean(lead)) throw new TypeError("give id, for one case, or lead, for the cases of one lead, and not both");
  if (id) {
    if (input.page !== undefined && input.page !== null) throw new TypeError("page goes with lead, not with id");
    if (id.length > LEADS_LIMITS.caseIdMaximumLength || !CASE_ID.test(id)) throw new TypeError("id is not the id of a case; ask for a lead's cases to get the ids");
    return { id, lead: null, page: null };
  }
  if (lead.length > LEADS_LIMITS.slugMaximumLength || !isSlug(lead)) throw new TypeError("lead must be a lead's slug: lower-case words joined by hyphens");
  return { id: null, lead, page: wholeNumber(input.page, "page", 1, LEADS_LIMITS.casePageMaximum, 1) };
}

const emptyCasesAnswer = (request) => ({
  capability_reference: LEAD_CASES_CAPABILITY_REFERENCE,
  availability: "complete",
  request,
  note: LEAD_NOT_A_FINDING,
  label_meanings: LEAD_LABEL_MEANINGS,
  available: false,
  reason: null,
  lead: null,
  input_sha256: null,
  input_path: null,
  published: null,
  case_count: null,
  page: null,
  pages: null,
  page_size: null,
  order: null,
  read_on: null,
  cases: null,
  case: null,
  rows_withheld: 0,
  next_page: null,
  error: null,
});

const fillStatement = (statement, values) => String(statement ?? "").replace(PAGE_PLACEHOLDER, (whole, name) => (values?.[name] === undefined || values?.[name] === null ? whole : String(values[name])));
const caseUrl = (id) => `${LEADS_API_ORIGIN}/cases/${id}`;
const notPublished = (error) => error?.status === 404;

async function casesOfLead(document, store, request) {
  const answer = emptyCasesAnswer(request);
  if (!Object.hasOwn(document.leads, request.lead)) {
    return { ...answer, availability: "not_found", error: `No lead has the slug ${request.lead}. list_leads gives every slug.` };
  }
  answer.lead = leadContext(document.leads[request.lead]);
  let index;
  try {
    index = await store.index();
  } catch (error) {
    if (notPublished(error)) return { ...answer, reason: "no case index is published" };
    return { ...answer, availability: "unavailable", reason: "the published case index could not be read", error: "the published case index could not be read" };
  }
  answer.input_sha256 = index.sha256;
  answer.input_path = LEAD_CASES_INDEX_PATH;
  const { document: published } = index;
  if (published?.schema !== LEAD_CASES_INDEX_SCHEMA || !Array.isArray(published.leads)) {
    return { ...answer, availability: "unavailable", reason: "the published case index has an unknown shape", error: "the published case index has an unknown shape" };
  }
  answer.published = { generated_at: published.generated_at ?? null, build_commit: published.build_commit ?? null };
  const row = published.leads.find((item) => item?.slug === request.lead);
  if (!row || row.cases_available !== true) {
    return { ...answer, reason: isText(row?.reason) ? row.reason : LEAD_CASES_UNPUBLISHED_REASON };
  }
  const publishedSize = Number.isSafeInteger(published.page_size) && published.page_size > 0 ? published.page_size : null;
  // A page here is a whole number of parts of one published file, so a request opens one file.
  let size = Math.min(LEADS_LIMITS.casePageSize, publishedSize ?? 1);
  while (publishedSize && publishedSize % size) size -= 1;
  if (!isCount(row.case_count) || !isCount(row.pages) || !publishedSize) {
    return { ...answer, availability: "unavailable", reason: "the published case index does not count this lead's cases", error: "the published case index does not count this lead's cases" };
  }
  const pages = Math.max(1, Math.ceil(row.case_count / size));
  const paged = { ...answer, available: true, case_count: row.case_count, page: request.page, pages, page_size: size, read_on: row.read_on ?? null };
  if (request.page > pages) {
    return { ...paged, availability: "not_found", available: true, error: `This lead has ${pages} page${pages === 1 ? "" : "s"} of cases.` };
  }
  const first = (request.page - 1) * size;
  const file = Math.floor(first / publishedSize) + 1;
  let part;
  try {
    part = await store.page(request.lead, file);
  } catch {
    return { ...paged, availability: "unavailable", available: false, reason: "a published page of cases could not be read", error: "a published page of cases could not be read" };
  }
  if (part?.schema !== LEAD_CASE_PAGE_SCHEMA || part.lead !== request.lead || !Array.isArray(part.cases)) {
    return { ...paged, availability: "unavailable", available: false, reason: "a published page of cases has an unknown shape", error: "a published page of cases has an unknown shape" };
  }
  const slice = part.cases.slice(first % publishedSize, (first % publishedSize) + size);
  const shown = slice.filter((item) => LEAD_CASE_LABELS.includes(item?.label) && CASE_ID.test(item?.id ?? ""));
  return {
    ...paged,
    order: part.order ?? null,
    read_on: part.read_on ?? paged.read_on,
    cases: shown.map((item) => ({
      id: item.id,
      lead: request.lead,
      label: item.label,
      date: item.date ?? null,
      title: item.title ?? null,
      agency: item.agency ?? null,
      statement: fillStatement(item.statement, item.values),
      sides: item.sides ?? null,
      record_url: isWebUrl(item.record_url) ? item.record_url : null,
      case_url: caseUrl(item.id),
    })),
    rows_withheld: slice.length - shown.length,
    next_page: request.page < pages ? request.page + 1 : null,
  };
}

const valuesOfSide = (side) => Object.fromEntries((Array.isArray(side?.fields) ? side.fields : []).map(({ name, value }) => [name, value]));

function casePart(item) {
  const { statement, label, sides, differs, timeline, ordinary_explanation, would_settle_it } = item;
  return {
    label,
    statement: fillStatement(statement, valuesOfSide(sides?.[0])),
    sides,
    differs: differs ?? [],
    timeline: timeline ?? [],
    ordinary_explanation: ordinary_explanation ?? null,
    would_settle_it: would_settle_it ?? null,
  };
}

async function oneCase(document, store, request) {
  const answer = emptyCasesAnswer(request);
  let item;
  try {
    item = await store.caseFile(request.id);
  } catch (error) {
    if (notPublished(error)) return { ...answer, availability: "not_found", error: `No case is published with the id ${request.id}.` };
    return { ...answer, availability: "unavailable", reason: "the published case could not be read", error: "the published case could not be read" };
  }
  if (item?.schema !== LEAD_CASE_SCHEMA || item.id !== request.id || !Array.isArray(item.sides) || !item.sides.length) {
    return { ...answer, availability: "unavailable", reason: "the published case has an unknown shape", error: "the published case has an unknown shape" };
  }
  // The publisher refuses these rows. A file that carries one is not shown.
  if (!LEAD_CASE_LABELS.includes(item.label)) {
    return { ...answer, availability: "not_found", rows_withheld: 1, error: `No case is published with the id ${request.id}.` };
  }
  const also = (Array.isArray(item.also) ? item.also : []).filter((other) => Array.isArray(other?.sides) && other.sides.length);
  const shownAlso = also.filter((other) => LEAD_CASE_LABELS.includes(other.label));
  const context = (slug) => (Object.hasOwn(document.leads, slug) ? leadContext(document.leads[slug]) : null);
  return {
    ...answer,
    available: true,
    lead: context(item.lead),
    case: {
      id: item.id,
      lead: item.lead,
      mismatch_kind: item.mismatch_kind ?? null,
      case_url: caseUrl(item.id),
      ...casePart(item),
      searched: item.searched ?? [],
      sources: item.sources ?? [],
      also: shownAlso.map((other) => ({ lead: other.lead, page_url: isSlug(other.lead) ? leadPageUrl(other.lead) : null, ...casePart(other) })),
    },
    rows_withheld: also.length - shownAlso.length,
  };
}

/**
 * Explicit provider over the lead file and a store of published case files.
 * The store gives `index()`, the parsed index with the SHA-256 of the bytes
 * read, `page(slug, number)` and `caseFile(id)`. A read that finds no file
 * throws an error whose `status` is 404.
 */
export function leadCasesProvider(document, store) {
  return Object.freeze({
    id: LEAD_CASES_PROVIDER_ID,
    async get(input) {
      const request = normalizeLeadCasesInput(input);
      validateLeadsDocument(document);
      return boundedCopy(await (request.id ? oneCase(document, store, request) : casesOfLead(document, store, request)));
    },
  });
}

export async function executeLeadCases(provider, input = {}) {
  if (provider?.id !== LEAD_CASES_PROVIDER_ID) throw new TypeError("lead cases need their registered provider");
  return provider.get(input);
}

const formatFigure = (value) => FORMAT_NUMBER.format(value);
const labelLine = (labels) => (labels ? ` Labels: ${LEAD_MATCH_STATUSES.map((status) => `${formatFigure(labels[status])} ${status.replace("_", " ")}`).join(", ")}.` : "");

export function formatLeadsListText(result) {
  const lines = result.leads.map((lead) => `- ${lead.title} (out of ${formatFigure(lead.out_of)} ${lead.out_of_label}; ${lead.record_kinds.join(" and ")}; ${lead.mismatch_kind}).${labelLine(lead.labels)} ${lead.page_url}`);
  return [
    `${result.leads.length} of ${result.matched} leads, from the lead file of ${result.generated_at}. ${result.note}`,
    ...lines,
    result.next_offset === null ? "This is the last page." : `For the next page, repeat the request with offset ${result.next_offset}.`,
    "Each lead's does_not_show says what its count leaves open. Use get_lead with a slug for the parts of the whole and the sources.",
  ].join("\n");
}

export function formatLeadText(result) {
  if (!result.lead) return result.error;
  const { lead } = result;
  return [
    `${lead.title}. Out of ${formatFigure(lead.out_of)} ${lead.out_of_label}.${labelLine(lead.labels)}`,
    result.note,
    `Parts: ${lead.parts.map((part) => `${part.label}: ${formatFigure(part.value)}`).join("; ")}.`,
    `Usually this is: ${lead.ordinary_explanations.join(" ")}`,
    `What the count does not show: ${lead.does_not_show.join(" ")}`,
    `What would settle it: ${lead.would_settle_it.join(" ")}`,
    `Read: ${lead.what_was_read.map((reading) => `${reading.source}, ${reading.read_on}`).join("; ")}.`,
    lead.cases.available ? `Cases: use get_case with lead ${lead.slug}.` : "No case files were published when this lead file was written; get_case says whether there are any now.",
    lead.page_url,
  ].join("\n");
}

export function formatLeadCasesText(result) {
  if (result.availability !== "complete") return result.error;
  const about = result.lead ? `${result.lead.title} (out of ${formatFigure(result.lead.out_of)} ${result.lead.out_of_label}).${labelLine(result.lead.labels)} ${result.lead.page_url}` : "";
  if (result.case) {
    const item = result.case;
    return [
      `Case ${item.id}, labelled ${item.label}: ${item.statement}`,
      result.note,
      ...item.sides.map((side) => `- ${side.source}, read ${side.read_on}: ${side.fields.map((field) => `${field.label}: ${field.value}`).join("; ")}. ${side.record_url}`),
      item.ordinary_explanation ? `Usually this is: ${item.ordinary_explanation}` : "",
      item.would_settle_it ? `What would settle it: ${item.would_settle_it}` : "",
      about ? `The lead: ${about}` : "",
    ].filter(Boolean).join("\n");
  }
  if (!result.available) return [`No cases can be read for this lead: ${result.reason}.`, result.note, about].filter(Boolean).join("\n");
  return [
    `Page ${result.page} of ${result.pages}: ${result.cases.length} of ${formatFigure(result.case_count)} cases, ${result.order ?? "in published order"}. ${result.note}`,
    ...result.cases.map((item) => `- ${item.id} (${item.label}, ${item.date ?? "no date"}): ${item.statement} ${item.record_url ?? ""}`.trimEnd()),
    result.next_page === null ? "This is the last page." : `For the next page, repeat the request with page ${result.next_page}.`,
    `The lead: ${about}`,
  ].join("\n");
}
