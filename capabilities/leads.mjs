import { PROCUREMENT_OVERSIGHT_PAGE_SLUGS } from "./procurement_oversight.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const LEADS_VERSION = 1;
export const LEADS_SCHEMA = `cityscroll.leads.v${LEADS_VERSION}`;
export const LEADS_URL = "data/leads.json";
export const LEADS_MAX_RESPONSE_BYTES = RESEARCH_STRUCTURED_MAX_BYTES;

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

function boundedCopy(result) {
  if (researchResponseBytes(result) > LEADS_MAX_RESPONSE_BYTES) {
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
  });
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
