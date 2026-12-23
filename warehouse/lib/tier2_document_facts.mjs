/**
 * Verbatim checker for an offline solicitation model pass.
 *
 * The refresh uses this pass only to write review leads. It does not copy
 * accepted candidates onto published rows. Every candidate is still checked:
 *   1. Its id/type, role, and applicability belong to the closed vocabulary.
 *   2. Its excerpt (20-420 chars) matches verbatim (case-insensitive after
 *      whitespace normalization) inside the cited pdf_page's actual extracted text.
 *   3. Requirement wording, values, applicability and event dates are
 *      directly corroborated inside that exact verbatim excerpt.
 *   4. Tier-1 deterministic facts always take precedence on duplicate ids.
 *
 * Runs strictly offline when explicitly enabled (--tier2-ollama-url together
 * with --tier2-leads-out) and caches answers by file hash, schema, model and
 * the exact prompt, including page text. Publication still rechecks model
 * items already stored on kept rows.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { noticeDate, noticeDateProblem, printedDates, standingPage } from "./navigator_rfx_addendum_dates.mjs";
import { isAmendmentLabel, parseLocalDate } from "./navigator_rfx_document_facts.mjs";

export const TIER2_SCHEMA_VERSION = "tier2_verbatim_facts.v1";
export const DEFAULT_TIER2_MODEL = "qwen2.5:7b";

export const TIER2_FACT_VOCABULARY = Object.freeze({
  "mwbe-goals": Object.freeze({
    role: "participation_plan",
    subject: "M/WBE participation goal",
    keywordRe: /\b(?:m\/?wbe|minority|women[-\s]+owned|local\s+law\s+1)\b/i,
    requireValueSignalRe: /(?:\b\d+(?:\.\d+)?\s*(?:%|percent\b)|\bno\s+m\/?wbe\b|\b0\s*%|\bwaived\b|\bnot\s+applicable\b)/i,
  }),
  "mwbe-schedule-b": Object.freeze({
    role: "participation_plan",
    subject: "M/WBE Schedule B participation plan",
    keywordRe: /\bschedule\s*b\b/i,
  }),
  "prevailing-wage": Object.freeze({
    role: "labor_compliance",
    subject: "Prevailing wage / Labor Law compliance",
    keywordRe: /\b(?:prevailing\s+(?:wage|rate)|labor\s+law|section\s+220|section\s+230|article\s+8)\b/i,
  }),
  "bid-bond": Object.freeze({
    role: "bond_insurance",
    subject: "Bid bond",
    keywordRe: /\b(?:bid\s+bond|bid\s+security|bid\s+deposit)\b/i,
  }),
  "performance-bond": Object.freeze({
    role: "bond_insurance",
    subject: "Performance bond",
    keywordRe: /\b(?:performance\s+bond|performance\s+security)\b/i,
  }),
  "payment-bond": Object.freeze({
    role: "bond_insurance",
    subject: "Payment bond",
    keywordRe: /\b(?:payment\s+bond|payment\s+security)\b/i,
  }),
  "cgl-insurance": Object.freeze({
    role: "bond_insurance",
    subject: "Commercial general liability insurance",
    keywordRe: /\b(?:commercial\s+general\s+liability|general\s+liability|\bcgl\b)\b/i,
  }),
  "liquidated-damages": Object.freeze({
    role: "proposed_agreement",
    subject: "Liquidated damages",
    keywordRe: /\bliquidated\s+damages?\b/i,
  }),
  "period-of-performance": Object.freeze({
    role: "proposed_agreement",
    subject: "Contract term / period of performance",
    keywordRe: /\b(?:period\s+of\s+performance|contract\s+term|consecutive\s+calendar\s+days|days?\s+from\s+(?:the\s+date\s+of\s+)?(?:written\s+)?notice\s+to\s+proceed|term\s+of\s+(?:the\s+)?contract|completion\s+time|anticipated\s+construction\s+starts?)\b/i,
  }),
  "basis-for-award": Object.freeze({
    role: "solicitation_instructions",
    subject: "Basis for award",
    keywordRe: /\b(?:lowest\s+responsive|responsible\s+bidder|basis\s+(?:of|for)\s+award|best\s+value|award(?:ed)?\s+to)\b/i,
  }),
  "submission-channel": Object.freeze({
    role: "solicitation_instructions",
    subject: "Submission channel",
    keywordRe: /\b(?:passport|submit(?:ted)?\s+(?:their\s+bids?\s+)?electronically|electronic\s+(?:bid\s+)?submission|sealed\s+bid)\b/i,
  }),
  "experience-requirement": Object.freeze({
    role: "eligibility_evidence",
    subject: "Contractor experience requirement",
    keywordRe: /\b(?:years?\s+(?:of\s+)?experience|minimum\s+qualifications?|prior\s+(?:experience|contracting\s+history)|comparable\s+(?:work|projects?))\b/i,
  }),
  "questions-channel": Object.freeze({
    role: "solicitation_instructions",
    subject: "Questions & inquiries channel",
    keywordRe: /\b(?:questions?|inquir(?:y|ies)|discussion\s+with\s+buyer)\b/i,
  }),
  "pre-bid-attendance": Object.freeze({
    role: "event_notice",
    subject: "Pre-bid conference / site visit attendance",
    keywordRe: /\b(?:pre[-\s]*bid|pre[-\s]*proposal|site\s+visit|walk[-\s]*through)\b/i,
  }),
});

const EVENT_KEYWORD_RE = Object.freeze({
  pre_bid_conference: /\b(?:pre[-\s]*bid|pre[-\s]*proposal|pre[-\s]*solicitation\s+conference)\b/i,
  site_visit: /\b(?:site\s+visit|walk[-\s]*through|walkthrough)\b/i,
  questions_deadline: /\b(?:questions?|inquir(?:y|ies))\b.*\b(?:due|by|deadline|no\s+later\s+than|submitted|extended)\b/i,
  response_deadline: /\b(?:bids?|proposals?|responses?|submissions?)\b.*\b(?:due|received|submitted|no\s+later\s+than|deadline|extended)\b/i,
  bid_opening: /\b(?:bid\s+opening|public\s+opening|bids?\s+(?:will\s+be\s+)?opened)\b/i,
});

const EXAMPLE_OR_TEMPLATE_RE = /\b(?:for\s+example|e\.g\.|hypothetical|example\s*:|sample\s+only|assume\s+that|suppose\s+that|the\s+vendor\s+has\s+not\s+identified\s+any\s+subcontractors)\b/i;

const ALLOWED_APPLICABILITY = new Set(["required", "not_applicable", "conditional", "informational"]);
const ALLOWED_EVENT_TYPES = new Set([
  "pre_bid_conference",
  "site_visit",
  "questions_deadline",
  "response_deadline",
  "bid_opening",
]);
const NEGATIVE_EXCERPT_RE = /\b(?:0\s*%|n\/a|not\s+applicable|not\s+required|no\s+(?:bid\s+|performance\s+|payment\s+)?bond|not\s+subject|waived|none\s+required|no\s+m\/?wbe\s+goal|0\s+percent)\b/i;
const LOCAL_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/;
const REQUIREMENT_IDS = new Set([
  "prevailing-wage", "bid-bond", "performance-bond", "payment-bond", "pre-bid-attendance",
  "experience-requirement", "cgl-insurance", "mwbe-goals",
]);
const REQUIREMENT_RE = /\b(?:must|shall|required|mandatory|obligated)\b/i;
const QUALIFIED_REQUIREMENT_RE = /\b(?:if|elects?|may|invited|encouraged|welcome|optional|not|unless)\b/i;
const MANDATORY_ATTENDANCE_RE = /\b(?:(?:must|shall|required to)\s+attend|(?:attendance|(?:pre[-\s]*(?:bid|proposal)\s+(?:conference|meeting))|site visit)\b[^.!?]*\b(?:is|are)\s+(?:required|mandatory)|(?:mandatory|required)\s+(?:(?:pre[-\s]*(?:bid|proposal)\s+)?(?:conference|meeting)|site visit|walk[-\s]*through|attendance))\b/i;
const PRINTED_TIME_RE = /\b(\d{1,2})(?::([0-5]\d)(?::([0-5]\d))?)?\s*([ap]\.?m)\b|\b(\d{1,2}):([0-5]\d)(?::([0-5]\d))?\b/gi;
const MONTHS = [
  ["january", "jan"],
  ["february", "feb"],
  ["march", "mar"],
  ["april", "apr"],
  ["may", "may"],
  ["june", "jun"],
  ["july", "jul"],
  ["august", "aug"],
  ["september", "sep", "sept"],
  ["october", "oct"],
  ["november", "nov"],
  ["december", "dec"],
];

function normalizeSpace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function findVerbatimMatch(pageText, candidateExcerpt) {
  const normPage = normalizeSpace(pageText);
  const normCand = normalizeSpace(candidateExcerpt);
  if (normCand.length < 20 || normCand.length > 420) return null;
  const idx = normPage.toLowerCase().indexOf(normCand.toLowerCase());
  if (idx === -1) return null;
  return normPage.slice(idx, idx + normCand.length);
}

function excerptMentionsDate(excerpt, localIso) {
  const m = LOCAL_ISO_RE.exec(localIso);
  if (!m) return false;
  const year = m[1];
  const monthNum = Number(m[2]);
  const dayNum = Number(m[3]);
  const lower = excerpt.toLowerCase();
  const names = MONTHS[monthNum - 1] || [];
  const hasMonthWord = names.some((name) => new RegExp(`\\b${name}\\.?\\s+0?${dayNum}\\b`, "i").test(lower));
  const hasSlashDate = new RegExp(`\\b0?${monthNum}[/-]0?${dayNum}[/-](?:${year}|${year.slice(2)})\\b`).test(lower);
  const hasIsoDate = lower.includes(`${year}-${m[2]}-${m[3]}`);
  return hasMonthWord || hasSlashDate || hasIsoDate;
}

function corroboratedEventLocal(local, excerpt) {
  const day = local.slice(0, 10);
  if (local === day) return day;
  const proposedHour = Number(local.slice(11, 13));
  const proposedMinute = Number(local.slice(14, 16));
  const proposedSecond = Number(local.slice(17, 19));
  const printedTimes = excerpt.matchAll(PRINTED_TIME_RE);
  for (const [, hour, minute, second, meridiem, clockHour, clockMinute, clockSecond] of printedTimes) {
    let hours = Number(hour ?? clockHour);
    if (meridiem) {
      if (hours < 1 || hours > 12) continue;
      hours = hours % 12 + (meridiem.toLowerCase().startsWith("p") ? 12 : 0);
    }
    if (hours === proposedHour && Number(minute ?? clockMinute ?? 0) === proposedMinute
      && Number(second ?? clockSecond ?? 0) === proposedSecond) return local;
  }
  return day;
}

function factExcerptProblem(id, applicability, value, excerpt) {
  const vocab = TIER2_FACT_VOCABULARY[id];
  if (EXAMPLE_OR_TEMPLATE_RE.test(excerpt)) return "example_or_template_text";
  if (!vocab.keywordRe.test(excerpt)) return "domain_keyword_not_in_excerpt";
  if (applicability === "required" && REQUIREMENT_IDS.has(id)) {
    const wording = id === "pre-bid-attendance" ? MANDATORY_ATTENDANCE_RE : REQUIREMENT_RE;
    if (!wording.test(excerpt) || QUALIFIED_REQUIREMENT_RE.test(excerpt)) {
      return id === "pre-bid-attendance" ? "mandatory_attendance_not_in_excerpt" : "requirement_not_in_excerpt";
    }
  }
  if (id === "experience-requirement" && !/\d/.test(excerpt)) return "experience_quantity_not_in_excerpt";
  if (vocab.requireValueSignalRe && !vocab.requireValueSignalRe.test(excerpt)) return "value_signal_not_in_excerpt";
  return valueCorroboratedByExcerpt(id, applicability, value, excerpt);
}

function eventExcerptProblem(type, local, excerpt) {
  if (!excerptMentionsDate(excerpt, local)) return "event_date_not_in_excerpt";
  if (!EVENT_KEYWORD_RE[type].test(excerpt)) return "event_keyword_not_in_excerpt";
  return null;
}

function isPublishedModelEvent(event) {
  return /-t2-p\d+$/.test(event.id);
}

export function recheckPublishedTier2Row(row) {
  const facts = (row.facts || []).filter((fact) =>
    !fact.locator?.startsWith("tier2_verified_")
    || (Object.hasOwn(TIER2_FACT_VOCABULARY, fact.id) && ALLOWED_APPLICABILITY.has(fact.applicability)
      && fact.excerpt && !factExcerptProblem(fact.id, fact.applicability, fact.value, fact.excerpt)));
  let eventsChanged = false;
  const events = (row.events || []).flatMap((event) => {
    if (!isPublishedModelEvent(event)) return [event];
    if (!ALLOWED_EVENT_TYPES.has(event.type) || !event.excerpt || eventExcerptProblem(event.type, event.local, event.excerpt)) {
      eventsChanged = true;
      return [];
    }
    const local = corroboratedEventLocal(event.local, event.excerpt);
    if (local === event.local) return [event];
    eventsChanged = true;
    return [{ ...event, local }];
  });
  return facts.length !== (row.facts || []).length || eventsChanged ? { ...row, facts, events } : row;
}

function valueCorroboratedByExcerpt(id, applicability, value, excerpt) {
  if (applicability === "not_applicable" && !NEGATIVE_EXCERPT_RE.test(excerpt)) {
    return "negative_applicability_not_in_excerpt";
  }
  const valueStr = value == null ? "" : String(value).trim();
  if (!valueStr) return null;
  if (id === "mwbe-goals" && applicability === "required") {
    const pct = /(\d+(?:\.\d+)?)\s*%/.exec(valueStr);
    if (pct && !new RegExp(`\\b${pct[1].replace(".", "\\.")}\\s*(?:%|percent)`, "i").test(excerpt)) {
      return "mwbe_percentage_not_in_excerpt";
    }
  }
  if (id === "cgl-insurance") {
    const money = /\$[\d,]+(?:\.\d{2})?/.exec(valueStr);
    if (money && !excerpt.includes(money[0])) {
      return "cgl_amount_not_in_excerpt";
    }
  }
  return null;
}

/** Why an addendum's proposed date cannot be published: the checks every other addendum date gets. */
function amendmentEventProblem({ excerpt, day, issued }) {
  const printed = printedDates(excerpt, day, parseLocalDate);
  // The page prints a full date and the model answered another year.
  if (printed.any && !printed.onDay.length) return "event_date_not_in_excerpt";
  return printed.onDay.some((raw) => noticeDateProblem({ statement: excerpt, raw, issued, parseLocalDate }))
    ? "event_date_contradicted"
    : null;
}

function pageContext(pageText, quote) {
  if (!pageText || !quote) return null;
  const page = normalizeSpace(pageText);
  const needle = normalizeSpace(quote);
  if (!needle) return null;
  const index = page.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return null;
  return page.slice(Math.max(0, index - 300), Math.min(page.length, index + needle.length + 300));
}

function recordTier2Lead(leads, { kind, raw, pageText, outcome, quote, page, value, date, applicability }) {
  const id = typeof raw?.id === "string" ? raw.id.trim() : "";
  const type = typeof raw?.type === "string" ? raw.type.trim() : "";
  const proposedValue = value !== undefined
    ? value
    : (typeof raw?.value === "string" && raw.value.trim() ? raw.value.trim().slice(0, 180) : null);
  const proposedDate = date !== undefined
    ? date
    : (typeof raw?.local === "string" ? raw.local.trim() : null);
  const parsedPage = page !== undefined
    ? page
    : (Number.isInteger(raw?.pdf_page) ? raw.pdf_page : Number.parseInt(String(raw?.pdf_page ?? ""), 10));
  const quoteText = quote !== undefined ? quote : (typeof raw?.excerpt === "string" ? raw.excerpt : null);
  const context = pageContext(pageText, quoteText);
  const lead = {
    kind,
    ...(kind === "event" ? { type: type || null } : { id: id || null }),
    ...(kind === "event" ? { proposed_date: proposedDate || null } : { proposed_value: proposedValue || null }),
    applicability: applicability !== undefined
      ? applicability
      : (typeof raw?.applicability === "string" && raw.applicability.trim() ? raw.applicability.trim() : null),
    page: Number.isInteger(parsedPage) ? parsedPage : null,
    quote: quoteText || null,
    outcome,
  };
  if (context) lead.context = context;
  leads.push(lead);
}

/**
 * Deterministically verify LLM-proposed candidate facts and events against
 * the exact extracted PDF pages. Rejects anything not verbatim-grounded.
 * Also records one review lead per candidate. Callers that publish rows
 * must not copy accepted facts or events onto those rows.
 */
export function verifyTier2Candidates({
  candidates = {},
  pages = [],
  existingFactIds = new Set(),
  existingEventKeys = new Set(),
  withheldEventTypes = new Set(),
  isAmendment = false,
} = {}) {
  const pageTextByNumber = new Map();
  for (const page of Array.isArray(pages) ? pages : []) {
    if (Number.isInteger(page?.page_number) && typeof page.text === "string") {
      pageTextByNumber.set(page.page_number, isAmendment
        ? standingPage({ normalized_text: page.text }).normalized_text
        : page.text);
    }
  }
  const issued = isAmendment
    ? noticeDate(
      [...pageTextByNumber].sort(([left], [right]) => left - right).map(([, text]) => ({ normalized_text: normalizeSpace(text) })),
      parseLocalDate,
    )
    : null;
  const seenFactIds = new Set(existingFactIds);
  const seenEventKeys = new Set(existingEventKeys);
  const facts = [];
  const events = [];
  const rejected = [];
  const leads = [];

  for (const raw of Array.isArray(candidates?.facts) ? candidates.facts : []) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!Object.hasOwn(TIER2_FACT_VOCABULARY, id)) {
      rejected.push({ kind: "fact", id, reason: "unknown_fact_id" });
      recordTier2Lead(leads, { kind: "fact", raw, outcome: "unknown_fact_id" });
      continue;
    }
    if (seenFactIds.has(id)) {
      rejected.push({ kind: "fact", id, reason: "already_extracted" });
      recordTier2Lead(leads, { kind: "fact", raw, outcome: "already_extracted" });
      continue;
    }
    const applicability = typeof raw?.applicability === "string" ? raw.applicability.trim() : "";
    if (!ALLOWED_APPLICABILITY.has(applicability)) {
      rejected.push({ kind: "fact", id, reason: "invalid_applicability" });
      recordTier2Lead(leads, { kind: "fact", raw, outcome: "invalid_applicability" });
      continue;
    }
    const pdfPage = Number.isInteger(raw?.pdf_page) ? raw.pdf_page : Number.parseInt(String(raw?.pdf_page ?? ""), 10);
    const pageText = pageTextByNumber.get(pdfPage);
    if (!Number.isInteger(pdfPage) || pageText == null) {
      rejected.push({ kind: "fact", id, reason: "invalid_pdf_page" });
      recordTier2Lead(leads, { kind: "fact", raw, outcome: "invalid_pdf_page", applicability, page: pdfPage });
      continue;
    }
    const exactExcerpt = findVerbatimMatch(pageText, raw?.excerpt);
    if (!exactExcerpt) {
      rejected.push({ kind: "fact", id, reason: "excerpt_not_verbatim_on_page", pdf_page: pdfPage });
      recordTier2Lead(leads, {
        kind: "fact", raw, pageText, outcome: "excerpt_not_verbatim_on_page", applicability, page: pdfPage,
      });
      continue;
    }
    const value = typeof raw?.value === "string" && raw.value.trim() ? raw.value.trim().slice(0, 180) : null;
    const valProblem = factExcerptProblem(id, applicability, value, exactExcerpt);
    if (valProblem) {
      rejected.push({ kind: "fact", id, reason: valProblem, pdf_page: pdfPage });
      recordTier2Lead(leads, {
        kind: "fact", raw, pageText, outcome: valProblem, quote: exactExcerpt, applicability, page: pdfPage, value,
      });
      continue;
    }
    const vocab = TIER2_FACT_VOCABULARY[id];
    seenFactIds.add(id);
    facts.push({
      id,
      role: vocab.role,
      subject: vocab.subject,
      applicability,
      value,
      basis: typeof raw?.basis === "string" && raw.basis.trim() ? raw.basis.trim().slice(0, 160) : null,
      condition: typeof raw?.condition === "string" && raw.condition.trim() ? raw.condition.trim().slice(0, 160) : null,
      pdf_page: pdfPage,
      locator: `tier2_verified_${id}`,
      excerpt: exactExcerpt,
      excerpt_sha256: sha256Hex(exactExcerpt),
    });
    recordTier2Lead(leads, {
      kind: "fact", raw, pageText, outcome: "accepted", quote: exactExcerpt, applicability, page: pdfPage, value,
    });
  }

  for (const raw of Array.isArray(candidates?.events) ? candidates.events : []) {
    const type = typeof raw?.type === "string" ? raw.type.trim() : "";
    if (!ALLOWED_EVENT_TYPES.has(type)) {
      rejected.push({ kind: "event", type, reason: "unknown_event_type" });
      recordTier2Lead(leads, { kind: "event", raw, outcome: "unknown_event_type" });
      continue;
    }
    const proposedLocal = typeof raw?.local === "string" ? raw.local.trim() : "";
    if (!LOCAL_ISO_RE.test(proposedLocal)) {
      rejected.push({ kind: "event", type, reason: "invalid_local_timestamp" });
      recordTier2Lead(leads, { kind: "event", raw, outcome: "invalid_local_timestamp", date: proposedLocal });
      continue;
    }
    if (withheldEventTypes.has(type)) {
      rejected.push({ kind: "event", type, reason: "date_withheld" });
      recordTier2Lead(leads, { kind: "event", raw, outcome: "date_withheld", date: proposedLocal });
      continue;
    }
    const pdfPage = Number.isInteger(raw?.pdf_page) ? raw.pdf_page : Number.parseInt(String(raw?.pdf_page ?? ""), 10);
    const pageText = pageTextByNumber.get(pdfPage);
    if (!Number.isInteger(pdfPage) || pageText == null) {
      rejected.push({ kind: "event", type, reason: "invalid_pdf_page" });
      recordTier2Lead(leads, { kind: "event", raw, outcome: "invalid_pdf_page", date: proposedLocal, page: pdfPage });
      continue;
    }
    const exactExcerpt = findVerbatimMatch(pageText, raw?.excerpt);
    if (!exactExcerpt) {
      rejected.push({ kind: "event", type, reason: "excerpt_not_verbatim_on_page", pdf_page: pdfPage });
      recordTier2Lead(leads, {
        kind: "event", raw, pageText, outcome: "excerpt_not_verbatim_on_page", date: proposedLocal, page: pdfPage,
      });
      continue;
    }
    const problem = eventExcerptProblem(type, proposedLocal, exactExcerpt)
      ?? (isAmendment ? amendmentEventProblem({ excerpt: exactExcerpt, day: proposedLocal.slice(0, 10), issued }) : null);
    if (problem) {
      rejected.push({ kind: "event", type, reason: problem, pdf_page: pdfPage });
      recordTier2Lead(leads, {
        kind: "event", raw, pageText, outcome: problem, quote: exactExcerpt, date: proposedLocal, page: pdfPage,
      });
      continue;
    }
    const local = corroboratedEventLocal(proposedLocal, exactExcerpt);
    const key = `${type}|${local}`;
    const dayKey = `${type}|${local.slice(0, 10)}`;
    // A day-only event duplicates any existing reading for that day.
    if (seenEventKeys.has(key) || seenEventKeys.has(dayKey)
      || (local.length === 10 && [...seenEventKeys].some((seen) => seen.startsWith(`${dayKey}T`)))) {
      rejected.push({ kind: "event", type, reason: "already_extracted" });
      recordTier2Lead(leads, {
        kind: "event", raw, pageText, outcome: "already_extracted", quote: exactExcerpt, date: local, page: pdfPage,
      });
      continue;
    }
    seenEventKeys.add(key);
    const rawMode = typeof raw?.mode === "string" && raw.mode.trim() ? raw.mode.trim().slice(0, 120) : null;
    const modeCorroborated = rawMode
      && rawMode.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4).some((w) => exactExcerpt.toLowerCase().includes(w));
    events.push({
      id: `${type.replaceAll("_", "-")}-t2-p${pdfPage}`,
      type,
      local,
      timezone: "America/New_York",
      mode: modeCorroborated ? rawMode : null,
      pdf_page: pdfPage,
      excerpt: exactExcerpt,
      excerpt_sha256: sha256Hex(exactExcerpt),
    });
    recordTier2Lead(leads, {
      kind: "event", raw, pageText, outcome: "accepted", quote: exactExcerpt, date: local, page: pdfPage,
    });
  }

  return Object.freeze({
    facts: Object.freeze(facts),
    events: Object.freeze(events),
    rejected: Object.freeze(rejected),
    leads: Object.freeze(leads),
  });
}

const SIGNAL_PATTERNS = [
  { re: /schedule\s*a|general\s+conditions|bid\s+bond|performance\s+bond|payment\s+bond/i, weight: 5 },
  { re: /commercial\s+general\s+liability|workers['’]?\s+compensation|insurance\s+requirements/i, weight: 5 },
  { re: /m\/?wbe|minority\s+and\s+women|schedule\s*b|participation\s+goal/i, weight: 5 },
  { re: /prevailing\s+wage|labor\s+law|section\s+220|section\s+230/i, weight: 4 },
  { re: /liquidated\s+damages|period\s+of\s+performance|contract\s+term|consecutive\s+calendar\s+days/i, weight: 4 },
  { re: /pre[-\s]*bid|site\s+visit|walk[-\s]*through|questions?\s+(?:must|shall|are|due)|bid\s+opening|postpon/i, weight: 4 },
  { re: /basis\s+(?:of|for)\s+award|lowest\s+responsive|passport|submit\s+electronically|minimum\s+qualifications?|years?\s+of\s+experience/i, weight: 3 },
];

/**
 * Pick the highest-signal pages of a solicitation PDF for bounded Tier-2 reading.
 */
export function selectTier2ContextPages(pages, { maxPages = 10, maxCharsPerPage = 3200 } = {}) {
  const scored = [];
  for (const page of Array.isArray(pages) ? pages : []) {
    const text = normalizeSpace(page?.text || "");
    if (text.length < 40) continue;
    let score = page.page_number <= 3 ? 4 : 0;
    for (const rule of SIGNAL_PATTERNS) {
      if (rule.re.test(text)) score += rule.weight;
    }
    if (score > 0) {
      scored.push({ page_number: page.page_number, score, text: text.slice(0, maxCharsPerPage) });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.page_number - b.page_number);
  return scored.slice(0, maxPages).sort((a, b) => a.page_number - b.page_number);
}

function buildTier2Prompt({ label, contextPages }) {
  const allowedIds = Object.keys(TIER2_FACT_VOCABULARY).join(", ");
  const pageBlock = contextPages
    .map((p) => `--- PAGE ${p.page_number} ---\n${p.text}`)
    .join("\n\n");
  return [
    "You are extracting factual procurement requirements from an NYC solicitation PDF.",
    "Return ONLY valid JSON with keys \"facts\" (array) and \"events\" (array).",
    "CRITICAL RULES:",
    "1. Never invent, paraphrase, or combine text across pages. Every \"excerpt\" MUST be an EXACT, VERBATIM, contiguous 25-300 character substring copied straight from the single page named in \"pdf_page\".",
    "2. Only emit a fact when the page states an actual requirement, value, or explicit non-applicability (skip table of contents entries and blank form labels).",
    `3. Allowed fact ids: ${allowedIds}.`,
    "4. Allowed applicability: required, not_applicable, conditional, informational.",
    "5. Allowed event types: pre_bid_conference, site_visit, questions_deadline, response_deadline, bid_opening. Event \"local\" MUST be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS (24-hour Eastern time). Include a time only if printed in \"excerpt\" and always quote the date.",
    "6. Schema for each fact: {\"id\", \"applicability\", \"value\", \"basis\", \"pdf_page\", \"excerpt\"}.",
    "7. Schema for each event: {\"type\", \"local\", \"mode\", \"pdf_page\", \"excerpt\"}.",
    "",
    `Document label: ${label}`,
    "",
    pageBlock,
  ].join("\n");
}

/**
 * Run cached offline Tier-2 extraction via Ollama and deterministically verify
 * every single candidate against the extracted PDF pages.
 */
export async function extractTier2VerifiedFromPages({
  sha256,
  label,
  pages,
  existingFacts = [],
  existingEvents = [],
  existingAbstentions = [],
  ollamaUrl,
  model = DEFAULT_TIER2_MODEL,
  cacheDir = null,
  maxPages = 10,
  timeoutMs = 90_000,
  fetchImpl = globalThis.fetch,
}) {
  if (!ollamaUrl || !Array.isArray(pages) || pages.length === 0) {
    return { facts: [], events: [], rejected: [], leads: [], modelCalls: 0, cacheHit: false };
  }
  const existingFactIds = new Set((existingFacts || []).map((f) => f.id));
  const existingEventKeys = new Set((existingEvents || []).map((e) => `${e.type}|${e.local}`));

  const contextPages = selectTier2ContextPages(pages, { maxPages });
  if (contextPages.length === 0) {
    return { facts: [], events: [], rejected: [], leads: [], modelCalls: 0, cacheHit: false };
  }
  const prompt = buildTier2Prompt({ label, contextPages });
  const promptHash = sha256Hex(prompt);
  const cacheFile = cacheDir && sha256
    ? path.join(cacheDir, `${sha256}.${sha256Hex(model)}.${promptHash}.tier2.json`)
    : null;

  let rawCandidates = null;
  let cacheHit = false;
  let modelCalls = 0;

  if (cacheFile && existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (parsed?.schema === TIER2_SCHEMA_VERSION && parsed.model === model && parsed.prompt_hash === promptHash && parsed.candidates) {
        rawCandidates = parsed.candidates;
        cacheHit = true;
      }
    } catch {
      rawCandidates = null;
    }
  }

  if (!rawCandidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const endpoint = `${String(ollamaUrl).replace(/\/+$/, "")}/api/chat`;
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          stream: false,
          format: "json",
          options: { temperature: 0, num_ctx: 8192 },
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!response.ok) {
        throw new Error(`Tier-2 Ollama HTTP ${response.status}`);
      }
      modelCalls = 1;
      const body = await response.json();
      const content = body?.message?.content || body?.response || "{}";
      rawCandidates = JSON.parse(content);
    } catch {
      rawCandidates = { facts: [], events: [] };
    } finally {
      clearTimeout(timer);
    }

    if (cacheFile && modelCalls > 0) {
      mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeFileSync(
        cacheFile,
        `${JSON.stringify({ schema: TIER2_SCHEMA_VERSION, sha256, model, prompt_hash: promptHash, candidates: rawCandidates }, null, 2)}\n`,
      );
    }
  }

  const verified = verifyTier2Candidates({
    candidates: rawCandidates,
    pages,
    existingFactIds,
    existingEventKeys,
    withheldEventTypes: new Set((existingAbstentions || [])
      .map((item) => /^(.+)-changed-date$/.exec(item?.id || "")?.[1].replaceAll("-", "_"))
      .filter(Boolean)),
    isAmendment: isAmendmentLabel(label),
  });
  return {
    facts: verified.facts,
    events: verified.events,
    rejected: verified.rejected,
    leads: verified.leads,
    modelCalls,
    cacheHit,
  };
}
