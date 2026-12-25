/**
 * Deterministic, page-cited reading for recognized PASSPort solicitation templates.
 *
 * The rules deliberately recognize a narrow template/version pair. An unknown
 * document produces one explicit abstention and no positive requirement. OCR
 * and model inference are outside this module; page text and extraction quality
 * continue to come from the publisher-neutral document-processing interface.
 */
import { EVIDENCE_ROLES, STANDING_LABELS } from "../../site/procurement_contract_substance_contract.mjs";
import { sha256Hex } from "./document_processing.mjs";
import { firstReadableMatch, isOcrPage } from "./form_marks.mjs";
import { settleNoticeDates, standingPage } from "./navigator_rfx_addendum_dates.mjs";
import { isInQuestion, readRequirementStatements } from "./navigator_rfx_requirement_rules.mjs";

export const NAVIGATOR_DOCUMENT_FACTS_VERSION = "navigator_rfx_document_facts.v7";
export const NAVIGATOR_DOCUMENT_FACTS_ONTOLOGY_VERSION = "procurement_document_facts.v1";

const CONTRACT_TEMPLATE = "parks_supply_service_contract.v7-3-25";
const OPENING_TEMPLATE = "parks_bid_opening_notice.v1";
export const GENERIC_SOLICITATION_TEMPLATE = "nyc_solicitation_clauses.v1";
const ADDENDUM_LABEL = /\baddendum\s*#?\s*([1-9]\d{0,3})\b/i;
const AMENDMENT_LABEL = /\b(?:addendum|postponement|question\s*(?:and|&|-)\s*answer|question\s+responses?|q\s*&\s*a)\b/i;
/** An addendum, postponement or answers notice, by its published label. */
export function isAmendmentLabel(label) {
  return ADDENDUM_LABEL.test(String(label || "")) || AMENDMENT_LABEL.test(String(label || ""));
}
const TOC_LEADER = /(?:\.{4,}|(?:\.\s){4,})/;

const MONTHS = Object.freeze({
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
});

export function parseLocalDate(raw) {
  const text = String(raw || "").trim();
  const slash = /^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/.exec(text);
  if (slash) {
    const month = Number(slash[1]);
    const day = Number(slash[2]);
    const year = Number(slash[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const named = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})$/.exec(text);
  if (named) {
    const month = MONTHS[named[1].toLowerCase()];
    const day = Number(named[2]);
    const year = Number(named[3]);
    if (month && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  return null;
}

function parseLocalTime(raw) {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)$/i.exec(String(raw || "").trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  const isPm = match[3].toLowerCase().startsWith("p");
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
  if (isPm) hour = hour === 12 ? 12 : hour + 12;
  else hour = hour === 12 ? 0 : hour;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
}

function toLocalStamp(dateRaw, timeRaw) {
  const day = parseLocalDate(dateRaw);
  if (!day) return null;
  // A sentence that prints no hour publishes the day alone.
  if (timeRaw == null || String(timeRaw).trim() === "") return day;
  const time = parseLocalTime(timeRaw);
  return time ? `${day}T${time}` : null;
}

const DATE_TOKEN = "(?:\\d{1,2}\\/\\d{1,2}\\/20\\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+20\\d{2})";
const TIME_TOKEN = "\\d{1,2}(?::\\d{2})?\\s*(?:A\\.?M\\.?|P\\.?M\\.?)";

const GENERIC_EVENT_RULES = Object.freeze([
  {
    id: "pre-bid-conference",
    type: "pre_bid_conference",
    pattern: new RegExp(`(?:A\\s+)?(?:mandatory\\s+|optional\\s+)?Pre-?(?:Bid|Proposal)\\s+Conference\\s+(?:will\\s+take\\s+place|will\\s+be\\s+held|is\\s+scheduled)[^.\\n]{0,80}?\\bon\\s+(${DATE_TOKEN})\\s+at\\s+(${TIME_TOKEN})[^.\\n]{0,120}\\.?|Pre-?(?:Bid|Proposal)\\s+Conference\\s*:\\s*(${DATE_TOKEN})\\s+at\\s+(${TIME_TOKEN})`, "i"),
    dateGroup: [1, 3],
    timeGroup: [2, 4],
    modeOf(match) {
      const text = match[0];
      const parts = [];
      if (/\bmandatory\b/i.test(text)) parts.push("mandatory");
      else if (/\boptional\b/i.test(text)) parts.push("optional");
      if (/microsoft\s+teams/i.test(text)) parts.push("remote (Microsoft Teams)");
      return parts.length ? parts.join("; ") : null;
    },
  },
  {
    id: "site-visit",
    type: "site_visit",
    pattern: new RegExp(`(?:A\\s+)?(?:mandatory\\s+|optional\\s+)?Site\\s+Visit\\s+(?:will\\s+take\\s+place|will\\s+be\\s+held|is\\s+scheduled)[^.\\n]{0,80}?\\bon\\s+(?:(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),?\\s+)?(${DATE_TOKEN})(?:\\s+at\\s+|\\s*,\\s*)(${TIME_TOKEN})[^.\\n]{0,160}\\.?|Site\\s+Visit\\s*:\\s*(${DATE_TOKEN})\\s+at\\s+(${TIME_TOKEN})`, "i"),
    dateGroup: [1, 3],
    timeGroup: [2, 4],
    modeOf(match) {
      const text = match[0];
      if (/\bmandatory\b/i.test(text)) return "mandatory";
      if (/\boptional\b/i.test(text)) return "optional";
      return null;
    },
  },
  {
    id: "questions-deadline",
    type: "questions_deadline",
    pattern: new RegExp(`(?:Questions|RFIs?)\\s+(?:must\\s+be\\s+(?:submitted|received)|are\\s+due)(?:(?!${DATE_TOKEN})[^.\\n]){0,60}?(?:by|on|before)\\s+(${DATE_TOKEN})\\s+(?:at|by)\\s+(${TIME_TOKEN})[^.\\n]{0,80}\\.?|Questions\\s+due\\s*:\\s*(${DATE_TOKEN})\\s+at\\s+(${TIME_TOKEN})|Questions\\s+are\\s+due\\s+by\\s+(${DATE_TOKEN})(?!\\s*(?:at|by)\\s+${TIME_TOKEN})`, "i"),
    dateGroup: [1, 3, 5],
    timeGroup: [2, 4],
    modeOf: () => null,
  },
  {
    id: "response-deadline",
    type: "response_deadline",
    pattern: new RegExp(`(?:(?:bid|proposal|submission)\\s+(?:due|opening|receipt)\\s+date[^.\\n]{0,80}?(?:extended|postponed|changed|revised)\\s+to\\s+(${DATE_TOKEN})[^\\n]{0,120}?(?:at|by)\\s+(${TIME_TOKEN})[^.\\n]{0,60}\\.?|Bid\\s+date\\s+is\\s+(${DATE_TOKEN})\\.\\s*Bid\\s+due\\s+is\\s+by\\s+(${TIME_TOKEN})[^.\\n]{0,60}\\.?)`, "i"),
    dateGroup: [1, 3],
    timeGroup: [2, 4],
    modeOf: (match) => (/PASSPort/i.test(match[0]) ? "electronic via PASSPort" : null),
  },
  {
    id: "bid-opening",
    type: "bid_opening",
    pattern: new RegExp(`(?:attend\\s+the\\s+bid\\s+opening\\s+by\\s+way\\s+of\\s+Microsoft\\s+Teams\\s+at\\s+(${TIME_TOKEN})(?:\\s*E[SD]T)?\\s+on\\s+(${DATE_TOKEN})[^.\\n]{0,40}\\.?|Bid\\s+Opening\\s+has\\s+been\\s+extended\\s+to\\s+(${DATE_TOKEN})\\s+at\\s+(${TIME_TOKEN})[^.\\n]{0,60}\\.?|Bid\\s+Opening\\s+Date:\\s*(${DATE_TOKEN})\\s+Time:\\s*(${TIME_TOKEN})[^.\\n]{0,40})`, "i"),
    dateGroup: [2, 3, 5],
    timeGroup: [1, 4, 6],
    modeOf: (match) => (/microsoft\s+teams/i.test(match[0]) ? "remote (Microsoft Teams)" : null),
  },
]);

const GENERIC_SECTION_PATTERNS = Object.freeze([
  ["notice-to-bidders", "Notice to bidders", ["solicitation_instructions"], "solicitation", /(?:^|\b)(?:ELECTRONIC\s+BIDDING\s+NOTICE|NOTICE\s+TO\s+BIDDERS(?::|\b))/],
  ["information-for-bidders", "Information / instructions for bidders", ["solicitation_instructions"], "solicitation", /\b(?:INFORMATION\s+FOR\s+BIDDERS|INSTRUCTIONS\s+TO\s+(?:BIDDERS|PROPOSERS)|INSTRUCTIONS\s+FOR\s+RESPONDING)\b/],
  ["schedule-a", "Schedule A: contract requirements and insurance", ["bond_insurance", "scope_specification"], "solicitation", /\bSCHEDULE\s+A\b[\s\S]{0,120}\b(?:REFERENCE\s+ITEM\s+REQUIREMENTS|TYPES\s+OF\s+INSURANCE|GENERAL\s+CONDITIONS\s+TO\s+CONSTRUCTION)\b/],
  ["schedule-b", "Schedule B: M/WBE participation plan", ["participation_plan"], "solicitation", /\bSCHEDULE\s+B\b[\s\S]{0,80}\b(?:M\/WBE\s+(?:UTILIZATION\s+PLAN|PARTICIPATION\s+GOALS)|PART\s+1)\b/],
  ["bid-form", "Bid form and certifications", ["bid_form"], "solicitation", /\b(?:PART\s+I\s*[–—-]\s*BID\s+BOOK|BID\s+FORM|BIDDER['’]S\s+CERTIFICATE)\b/],
  ["scope-specifications", "Specifications and scope of work", ["scope_specification"], "solicitation", /\b(?:GENERAL\s+SPECIFICATIONS|DETAILED\s+SPECIFICATIONS|SECTION\s+II[:\s]+SCOPE\s+OF\s+(?:SERVICES|WORK))\b/],
  ["agreement", "Contract agreement / Appendix A", ["proposed_agreement"], "proposed", /\b(?:STANDARD\s+(?:CONSTRUCTION|SUPPLY\s+AND\s+SERVICE)\s+CONTRACT|APPENDIX\s+A\s+GENERAL\s+PROVISIONS)\b/],
  ["prevailing-wage-schedule", "Prevailing wage schedule", ["labor_compliance"], "solicitation", /\b(?:PREVAILING\s+WAGE\s+SCHEDULE|LABOR\s+LAW\s+ARTICLE\s+8\s*[-–—]\s*NYC\s+PUBLIC\s+WORKS)\b/],
]);

/**
 * High-precision verbatim clause matchers for general NYC solicitation PDFs
 * that do not match one of the hand-reviewed single-solicitation templates.
 * Every rule requires a complete, unambiguous sentence (never keyword-only
 * triggers) and emits exact verbatim excerpt + excerpt_sha256 + pdf_page.
 */
const GENERIC_CLAUSE_RULES = Object.freeze([
  {
    id: "mwbe-participation-goal",
    role: "participation_plan",
    subject: "Project M/WBE participation goal",
    applicability: "required",
    applicabilityOf(match) {
      const pct = Number(match[1] ?? match[2] ?? match[3] ?? match[4]);
      return pct === 0 ? "not_applicable" : "required";
    },
    basis: "verbatim M/WBE participation goal clause",
    condition: null,
    pattern: /(?:(?:the\s+)?(?:total\s+|combined\s+|project\s+)?M\/WBE\s+(?:participation\s+)?goals?(?:\s+for\s+this\s+(?:project|contract|solicitation))?\s*(?:is|are|shall be|has been set at|:)\s*(\d{1,3})\s*%[^.\n]{0,80}\.?|M\/WBE\s+Requirements\s+☐\s*NO\s+☒\s*YES\s+(\d{1,3})\s*%|Total\s+Participation\s+Goals?\s*[:\-–—]?\s*(\d{1,3})\s*%[^.\n]{0,60}\.?|(?:M\/WBE|MBE\/WBE)\s+participation\s+goal\s+of\s+(\d{1,3})\s*(?:%|percent)\b[^.\n]{0,40}\.)/i,
    valueOf(match) {
      const pct = Number(match[1] ?? match[2] ?? match[3] ?? match[4]);
      return Number.isInteger(pct) && pct >= 0 && pct <= 100 ? `${pct}%` : null;
    },
  },
  {
    id: "mwbe-utilization-plan",
    role: "participation_plan",
    subject: "Schedule B submission requirement",
    applicability: "required",
    basis: "verbatim Schedule B submission clause",
    condition: null,
    applicabilityOf(match) {
      return /\b(?:waiver\s+determination|otherwise\s+agree)\b/i.test(match[0]) ? "conditional" : "required";
    },
    pattern: /(?:proposers?|bidders?|respondents?|vendors?|contractors?)\s+(?:must|shall|(?:is|are|will be)\s+required to)\s+(?:complete|submit)\s+(?:a\s+completed\s+|the\s+)?Schedule\s+B\b[^.\n]{0,160}\.?|(?:The\s+)?bidders?\s+must\s+submit\s+the\s+approved\s+waiver\s+determination\s+or\s+otherwise\s+agree\s+to\s+the\s+Participations?\s+Goals?\s+as\s+stated\s+in\s+the\s+Schedule\s+B\b[^.\n]*\./i,
    valueOf: () => "Complete and submit Schedule B (M/WBE Utilization Plan)",
  },
  {
    id: "mwbe-technical-point-preference",
    role: "eligibility_evidence",
    subject: "M/WBE evaluation preference",
    applicability: "conditional",
    basis: "verbatim M/WBE evaluation preference clause",
    condition: "Proposer is a certified M/WBE",
    pattern: /(?:proposals?|proposers?)\s+from\s+(?:New York State|New York City|NYS|NYC|certified)[^.\n]{0,120}\bpoint\s+preference\s+of\s+(\d{1,2})\s*%[^.\n]{0,120}\./i,
    valueOf(match) {
      const pct = Number(match[1]);
      return Number.isInteger(pct) && pct > 0 && pct <= 25 ? `${pct}% of the total technical points earned` : null;
    },
  },
  {
    id: "mwbe-requirements-tab",
    role: "participation_plan",
    subject: "Where to verify M/WBE goals",
    applicability: "informational",
    basis: "verbatim PASSPort M/WBE tab instruction",
    condition: null,
    pattern: /The\s+M\/WBE\s+Participation\s+Goals\s+are\s+found\s+in\s+the\s+M\/WBE\s+Requirements\s+tab[^.\n]{0,160}\./i,
    valueOf: () => "M/WBE Requirements tab of the PASSPort RFx response",
  },
  {
    id: "submission-channel",
    role: "solicitation_instructions",
    subject: "How to submit",
    applicability: "required",
    basis: "verbatim PASSPort submission instruction",
    condition: null,
    pattern: /(?:(?:all\s+)?(?:bids?|proposals?|responses?)\s+(?:must|shall|are to)\s+be\s+submitted\s+(?:electronically\s+)?(?:via|through|in)\s+PASSPort\b[^.\n]{0,160}[.!]|BIDDERS\s+MUST\s+SUBMIT\s+THEIR\s+BIDS\s+ELECTRONICALLY\s+IN\s+PASSPORT[^.\n]{0,140}[.!]|PAPER\s+BID\s+SUBMISSIONS\s+ARE\s+NOT\s+ACCEPTABLE[^.\n]{0,140}\.|(?:bids?|proposals?|responses?)\s+(?:must|shall|are to)\s+be\s+(?:mailed|submitted\s+by\s+mail|submitted\s+on\s+paper)\b[^.\n]{0,140}[.!]|(?:bids?|proposals?|responses?)\s+(?:must|shall|are to)\s+be\s+(?:e-?mailed|submitted\s+by\s+e-?mail)\s+to\b[^.\n]{0,140}[.!]|(?:bids?|proposals?|responses?)\s+(?:must|shall|are to)\s+be\s+submitted\s+(?:through|via)\s+the\s+agency(?:['’]s)?\s+portal\b[^.\n]{0,140}[.!])/i,
    valueOf(match) {
      return classifySubmissionChannel(match[0]);
    },
  },
  {
    id: "questions-channel",
    role: "event_notice",
    subject: "Where to ask questions",
    applicability: "informational",
    basis: "verbatim PASSPort Discussion with Buyer instruction",
    condition: null,
    pattern: /(?:All\s+questions\s+must\s+be\s+submitted\s+in\s+the\s+[“"]?Discussion\s+with\s+Buyer[”"]?\s+forum\s+in\s+PASSPort\.|Request\s+for\s+Information\s+\(RFI\)\s+should\s+be\s+submitted\s+electronically\s+via\s+Discussion\s+with\s+Buyer[^.\n]{0,80}\.|Please\s+send\s+all\s+questions\s+to\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b)/i,
    valueOf: (match) => match[1] || "PASSPort “Discussion with Buyer” forum",
    basisOf: (match) => (match[1] ? "verbatim question email instruction" : "verbatim PASSPort Discussion with Buyer instruction"),
  },
  {
    id: "questions-deadline",
    role: "event_notice",
    subject: "Questions / RFI deadline",
    applicability: "required",
    basis: "verbatim question submission deadline",
    condition: null,
    pattern: /QUESTIONS\s+MUST\s+BE\s+RECEIVED\s+NO\s+LATER\s+THAN\s+([^.\n]{5,90})\./i,
    valueOf: (match) => match[1].trim(),
  },
  {
    id: "bid-bond",
    role: "bond_insurance",
    subject: "Bid bond / bid security",
    applicability: "required",
    applicabilityOf(match) {
      if (/(?:\b0\s*%|\bN\/A\b|\bnot\s+required\b)/i.test(match[0])) return "not_applicable";
      if (/\bconditional\b/i.test(match[0])) return "conditional";
      return "required";
    },
    basis: "verbatim bid security / bid bond clause",
    condition: null,
    pattern: /(?:Bid\s+Security\s+or\s+(\d{1,3})\s*%\s+of\s+Bid\s+Bid\s+Bond|A\s+Bid\s+Bond\s+or\s+a\s+Performance\s+Bond\s+is\s+not\s+required[^.\n]{0,80}\.?|Bid\s+Security\s+must\s+be\s+submitted\s+in\s+a\s+form\s+of\s+Bid\s+Bond[^.\n]{0,120}\.|Bid\s+Bond\s+[☒■]\s*N\/A|Bid\s+Bond\s+(?:in\s+the\s+amount\s+of\s+)?(\d{1,3})\s*%\s+of\s+(?:the\s+)?(?:Total\s+)?Bid|Bid\s+Security\s+(?:is\s+not\s+required|is\s+required)[^.\n]{0,100}\.|A\s+bid\s+bond\s+(?:equal\s+to\s+|of\s+)?(\d{1,3})\s*%\s+of\s+the\s+bid\s+(?:amount|price)\s+is\s+required[^.\n]{0,40}\.|Bid\s+bond\s+is\s+conditional[^.\n]{0,100}\.)/i,
    valueOf(match) {
      if (/(?:\b0\s*%|\bN\/A\b|\bnot\s+required\b)/i.test(match[0])) return "Not required (0% / N/A)";
      const pct = [match[1], match[2], match[3]].find((part) => part && /^\d+$/.test(part));
      if (/\bconditional\b/i.test(match[0])) return pct ? `Conditional ${pct}% of Bid` : "Conditional";
      return pct ? `${pct}% of Bid` : "Bid Bond or Certified Check required";
    },
  },
  {
    id: "performance-bond",
    role: "bond_insurance",
    subject: "Performance bond",
    applicability: "required",
    applicabilityOf(match) {
      return /(?:\b0\s*%|\bN\/A\b|\bnot\s+required\b)/i.test(match[0]) ? "not_applicable" : "required";
    },
    basis: "verbatim Schedule A performance bond clause",
    condition: null,
    pattern: /(?:obtain\s+performance\s+bonds?\s+in\s+the\s+amount\s+(\d{1,3})\s*%\s+of\s+(?:Bid|Contract)|Performance\s+Bond\s+[☒■]\s*N\/A|Performance\s+Bond\s+(\d{1,3})\s*%\s+of\s+(?:Total\s+)?(?:Bid|Contract))/i,
    valueOf(match) {
      if (/(?:\b0\s*%|\bN\/A\b|\bnot\s+required\b)/i.test(match[0])) return "Not required (0% / N/A)";
      const pct = match[1] || match[2];
      return pct ? `${pct}% of Contract` : "Required";
    },
  },
  {
    id: "payment-bond",
    role: "bond_insurance",
    subject: "Payment bond",
    applicability: "required",
    applicabilityOf(match) {
      return /(?:\b0\s*%|\bN\/A\b|\bnot\s+required\b)/i.test(match[0]) ? "not_applicable" : "required";
    },
    basis: "verbatim Schedule A payment bond clause",
    condition: null,
    pattern: /(?:obtain\s+payment\s+bonds?\s+in\s+the\s+amount\s+indicated\s+to\s+the\s+(\d{1,3})\s*%\s+of\s+(?:Bid|Contract)|Payment\s+Bond\s+[☒■]\s*N\/A|Payment\s+Bond\s+(\d{1,3})\s*%\s+of\s+(?:Total\s+)?(?:Bid|Contract))/i,
    valueOf(match) {
      if (/(?:\b0\s*%|\bN\/A\b|\bnot\s+required\b)/i.test(match[0])) return "Not required (0% / N/A)";
      const pct = match[1] || match[2];
      return pct ? `${pct}% of Contract` : "Required";
    },
  },
  {
    id: "insurance-commercial-general-liability",
    role: "bond_insurance",
    subject: "Commercial General Liability",
    applicability: "required",
    basis: "verbatim Schedule A checked insurance requirement",
    condition: null,
    pattern: /(?:[■☒]\s*Commercial\s+General\s+Liability[^$\n]{0,60}(\$[\d,]+(?:\.\d{2})?\s+per\s+occurrence(?:\s+\$[\d,]+(?:\.\d{2})?\s+aggregate)?)|Commercial\s+General\s+Liability(?:\s+insurance)?[^.\n]{0,80}?(?:of\s+)?(?:not\s+less\s+than\s+)?(\$[\d,]+(?:\.\d{2})?)\s+per\s+occurrence)/i,
    valueOf: (match) => (match[1] || `${match[2]} per occurrence`).replace(/\s+/g, " ").trim(),
  },
  {
    id: "insurance-workers-compensation",
    role: "bond_insurance",
    subject: "Workers’ Compensation",
    applicability: "required",
    basis: "verbatim Schedule A checked insurance requirement",
    condition: null,
    pattern: /[■☒]\s*Workers[’']?\s*Compensation\b[^.\n]{0,60}/i,
    valueOf: () => "Statutory",
  },
  {
    id: "insurance-commercial-auto-liability",
    role: "bond_insurance",
    subject: "Commercial Auto Liability",
    applicability: "required",
    basis: "verbatim Schedule A checked insurance requirement",
    condition: null,
    pattern: /[■☒]\s*Commercial\s+Auto(?:mobile)?\s+Liability\b[^.\n]{0,120}/i,
    valueOf(match) {
      const limit = /\$[\d,]+(?:\.\d{2})?[^.\n]{0,50}/i.exec(match[0]);
      return limit ? limit[0].trim() : "Required per Schedule A";
    },
  },
  {
    id: "insurance-professional-liability",
    role: "bond_insurance",
    subject: "Professional Liability Insurance",
    applicability: "required",
    basis: "verbatim Schedule A checked insurance requirement",
    condition: null,
    pattern: /[■☒]\s*Professional\s+Liability\b[^.\n]{0,120}/i,
    valueOf(match) {
      const limit = /\$[\d,]+(?:\.\d{2})?[^.\n]{0,50}/i.exec(match[0]);
      return limit ? limit[0].trim() : "Required per Schedule A";
    },
  },
  {
    id: "insurance-contractors-pollution-liability",
    role: "bond_insurance",
    subject: "Contractors Pollution Liability",
    applicability: "required",
    basis: "verbatim Schedule A checked insurance requirement",
    condition: null,
    pattern: /[■☒]\s*Contractors?['’]?\s+Pollution\s+Liability\b[^.\n]{0,120}/i,
    valueOf(match) {
      const limit = /\$[\d,]+(?:\.\d{2})?[^.\n]{0,50}/i.exec(match[0]);
      return limit ? limit[0].trim() : "Required per Schedule A";
    },
  },
  {
    id: "retained-percentage",
    role: "bond_insurance",
    subject: "Retained percentage (retainage)",
    applicability: "required",
    applicabilityOf: (match) => (/\b0\s*%|\bN\/A\b/i.test(match[0]) ? "not_applicable" : "required"),
    basis: "verbatim retainage clause",
    condition: null,
    pattern: /(?:Retained\s+Percentage\s+(\d{1,2})\s*%\s+of\s+(?:Voucher|Contract)|Retainage:\s*(\d{1,2})\s*%\s+of\s+the\s+voucher)/i,
    valueOf: (match) => `${match[1] || match[2]}% of voucher`,
  },
  {
    id: "maintenance-guaranty-security",
    role: "bond_insurance",
    subject: "Maintenance and guaranty security",
    applicability: "required",
    applicabilityOf: (match) => (/\b0\s*%|\bN\/A\b/i.test(match[0]) ? "not_applicable" : "required"),
    basis: "verbatim Schedule A maintenance security clause",
    condition: null,
    pattern: /Maintenance\s+and\s+Guaranty\s+Security\s+(\d{1,2})\s*%\s+of\s+total\s+Contract\s+amount/i,
    valueOf: (match) => `${match[1]}% of total Contract amount`,
  },
  {
    id: "guaranty-period",
    role: "bond_insurance",
    subject: "Guaranty / warranty period",
    applicability: "required",
    basis: "verbatim Schedule A guaranty period",
    condition: null,
    pattern: /Guaranty\s+Period\s+(\d{1,2}\s+(?:Year|Month)\(?s?\)?)/i,
    valueOf: (match) => match[1].trim(),
  },
  {
    id: "partial-payment",
    role: "pricing_schedule",
    subject: "Partial payment",
    applicability: "informational",
    basis: "verbatim Schedule A partial payment clause",
    condition: null,
    pattern: /(?:Partial\s+Payment:\s*(will\s+(?:not\s+)?be\s+allowed)\.?|[X☒■]\s*(will\s+be\s+allowed)\s+Article\s+\d+\s+of\s+Agreement\s+Partial\s+Payment)/i,
    valueOf: (match) => (match[1] || match[2]).trim(),
  },
  {
    id: "liquidated-damages",
    role: "pricing_schedule",
    subject: "Liquidated damages",
    applicability: "conditional",
    basis: "verbatim liquidated damages rate",
    condition: "Assessed on delay or unexcused non-performance",
    pattern: /(?:Liquidated\s+Damages:\s*(\$\s*[\d,]+(?:\.\d{2})?[^.\n]{0,80})\.|liquidated\s+damages\s+in\s+the\s+amount\s+of\s+(\$\s*[\d,]+(?:\.\d{2})?\s+per\s+day[^.\n]{0,80})\.?)/i,
    valueOf: (match) => (match[1] || match[2]).replace(/\s+/g, " ").trim(),
  },
  {
    id: "subcontracting",
    role: "scope_specification",
    subject: "Subcontracting limit",
    applicability: "conditional",
    basis: "verbatim subcontracting cap",
    condition: "Subject to agency approval",
    pattern: /Sub-?contracting:\s*(not\s+to\s+exceed\s+\d{1,3}\s*%\s+of\s+the\s+contract\s+value)/i,
    valueOf: (match) => match[1].trim(),
  },
  {
    id: "labor-law",
    role: "labor_compliance",
    subject: "Labor law and prevailing wage requirements",
    applicability: "required",
    applicabilityOf: (match) => (/not\s+subject\s+to\s+prevailing\s+wage/i.test(match[0]) ? "not_applicable" : "required"),
    basis: "verbatim Labor Law / prevailing wage clause",
    condition: null,
    pattern: /(?:this\s+contract\s+is\s+not\s+subject\s+to\s+prevailing\s+wage\.|[^.\n]{0,80}\b(?:subject to|must comply with|governed by|shall pay|required under|pursuant to)\b[^.\n]{0,80}\b(?:New York\s+(?:State\s+)?)?Labor\s+Law\s*(?:§|Section)\s*(220|230)\b[^.\n]{0,100}\.|LABOR\s+LAW\s+ARTICLE\s+8\s*[-–—]\s*NYC\s+PUBLIC\s+WORKS|[^.\n]*\b(?:are|is)\s+obligated\s+to\s+comply\s+with\s+prevailing\s+wage\s+requirements\s+under\s+the\s+NYS\s+Labor\s+Law\b[^.\n]*\.?)/i,
    valueOf(match) {
      if (/not\s+subject\s+to\s+prevailing\s+wage/i.test(match[0])) return "Not subject to prevailing wage";
      if (/ARTICLE\s+8/i.test(match[0])) return "New York Labor Law Article 8 / § 220 (prevailing wage)";
      if (match[1]) return `New York Labor Law § ${match[1]} (prevailing wage)`;
      return "New York Labor Law (prevailing wage)";
    },
  },
  {
    id: "addendum-review",
    role: "solicitation_instructions",
    subject: "Addendum review",
    applicability: "informational",
    basis: "verbatim addendum clause",
    condition: null,
    pattern: /(?:Except as otherwise stated below and any previous and subsequent Addenda,[^.\n]{0,160}remains unchanged\.|This\s+Addendum\s+(?:No\.?\s*#?\d+\s+)?(?:is\s+issued\s+to|modifies|amends|revises|extends|postpones|clarifies|provides)[^.\n]{0,160}\.|THE\s+FOLLOWING\s+(?:CHANGES|MODIFICATIONS|CLARIFICATIONS|REVISIONS)\s+(?:ARE\s+HEREBY\s+MADE|SHALL\s+APPLY)\s+TO\s+THE\s+(?:CONTRACT|BID|SOLICITATION|SPECIFICATIONS)[^.\n]{0,120}\.)/i,
    valueOf: () => "Solicitation modified by addendum — review addendum changes",
  },
  {
    id: "project-labor-agreement",
    role: "labor_compliance",
    subject: "Project Labor Agreement (PLA)",
    applicability: "required",
    applicabilityOf: (match) => (/not\s+subject\s+to\s+a\s+Project\s+Labor\s+Agreement|PLA\s+does\s+not\s+apply/i.test(match[0]) ? "not_applicable" : "required"),
    basis: "verbatim Project Labor Agreement clause",
    condition: null,
    pattern: /(?:this\s+(?:contract|project)\s+is\s+(?:not\s+)?subject\s+to\s+(?:a|the)\s+(?:NYC\s+)?Project\s+Labor\s+Agreement[^.\n]{0,120}\.|Project\s+Labor\s+Agreement\s*\(PLA\)\s+(?:applies|does\s+not\s+apply)[^.\n]{0,120}\.)/i,
    valueOf: (match) => (/not\s+subject|does\s+not\s+apply/i.test(match[0]) ? "PLA does not apply" : "Subject to NYC Project Labor Agreement (PLA)"),
  },
  {
    id: "experience-requirement",
    role: "eligibility_evidence",
    subject: "Minimum bidder experience",
    applicability: "required",
    basis: "verbatim bidder minimum experience clause",
    condition: null,
    pattern: /(?:bidders?|proposers?|contractors?)\s+(?:must|shall)\s+(?:have|possess|demonstrate)\s+(?:a\s+minimum\s+of\s+|at\s+least\s+)(\d{1,2})\s+(?:\(\d{1,2}\)\s+)?years(?:'|’)?\s+(?:of\s+)?(?:prior\s+|relevant\s+|continuous\s+|documented\s+)?experience[^.\n]{0,120}\./i,
    valueOf: (match) => `At least ${match[1]} years of experience required`,
  },
  {
    id: "basis-for-award",
    role: "solicitation_instructions",
    subject: "Basis for award",
    applicability: "informational",
    basis: "verbatim basis-for-award clause",
    condition: null,
    pattern: /(?:(?:THE\s+)?AWARD\s+(?:FOR\s+THIS\s+SOLICITATION\s+)?WILL\s+BE\s+MADE\s+(?:TO|[B]ASED\s+ON)\s+THE\s+LOWEST\s+(?:RESPONSIVE\s+AND\s+RESPONSIBLE|RESPONSIBLE\s+AND\s+RESPONSIVE|RESPONSIVE)\s+BIDDER[^.\n]{0,120}\.)/i,
    valueOf: () => "Lowest responsive and responsible bidder",
  },
  {
    id: "period-of-performance",
    role: "scope_specification",
    subject: "Period of performance (term of contract)",
    applicability: "required",
    basis: "verbatim contract performance period clause",
    condition: null,
    pattern: /(?:(?:THE\s+)?PERFORMANCE\s+PERIOD\s+OF\s+(?:THIS\s+)?CONTRACT\s+SHALL\s+BE:\s*FROM:\s*([A-Z]+\s+\d{1,2},\s+\d{4})\s+TO:\s*([A-Z]+\s+\d{1,2},\s+\d{4})|Period\s+of\s+Performance\s*\(term\s+of[^)]{0,40}\)?[^0-9\n]{0,40}[_\s]*(?<!\d)(\d{1,4})[_\s]+(Consecutive\s+Calendar\s+Days|Calendar\s+Days|Year\(?s?\)?)|Contract\s+(?:duration|term)\s+(?:shall\s+be|is|:)\s*(\d{1,4})\s+(consecutive\s+calendar\s+days|calendar\s+days|years?|months?)\b[^.\n]{0,40}\.)/i,
    valueOf(match) {
      if (match[1] && match[2]) return `${match[1]} to ${match[2]}`;
      if (match[3] && match[4]) return `${match[3]} ${match[4].trim()}`;
      if (match[5] && match[6]) return `${match[5]} ${match[6].trim()}`;
      return null;
    },
  },
]);

// These readings are scoped to the reviewed PDF revisions. In particular, the
// Addendum 2 review covers its attachments as well as the page 1 amendment notice.
const MERIDIAN_READINGS = new Map([
  ["49fa58072a4eb772a4c517c93842e4ed2cae097a4cc22db03bf82f9c439694dc", {
    template: "meridian_schedule_b.v1",
    sections: [
      ["schedule-b-part-1", "Schedule B, Part 1: M/WBE Participation Goals", ["participation_plan"], [1, 1], "Part 1: M/WBE Participation Goals"],
    ],
    rules: [
      ["mwbe-requirements-tab", "participation_plan", "Where to verify M/WBE goals", "informational", "M/WBE Requirements tab of the PASSPort RFx response", "Schedule B, Part 1", null, 1, "schedule_b_part_1", "The M/WBE Participation Goals are found in the M/WBE Requirements tab of your response to a Solicitation (RFx) in PASSPort."],
    ],
  }],
  ["47a49964eb7a5a65dbe4c62e3e9f461388fdd991446a14fcdb45b398c0ee2e31", {
    template: "meridian_rfp.v1",
    sections: [
      ["rfp-scope-and-mwbe", "Section II: Scope of Services and M/WBE Requirement", ["participation_plan"], [5, 7], "SECTION II: SCOPE OF SERVICES AND M/WBE REQUIREMENT"],
      ["rfp-evaluation", "Section III: Proposal Evaluation and Contract Award Procedures", ["eligibility_evidence"], [8, 8], "SECTION III: PROPOSAL EVALUATION AND CONTRACT AWARD PROCEDURES"],
    ],
    rules: [
      ["mwbe-utilization-plan", "participation_plan", "Schedule B submission requirement", "required", "Complete the Schedule B M/WBE Utilization Plan and submit it with the proposal", "RFP section II.C and the included Schedule B", "Solicitation is subject to M/WBE participation requirements under Administrative Code § 6-129", 6, "rfp_section_ii_c", "proposers must complete the Schedule B – M/WBE Utilization Plan and submit it with their proposal."],
      ["mwbe-technical-point-preference", "eligibility_evidence", "M/WBE evaluation preference", "conditional", "5% of the total technical points earned", "RFP section III.A, Evaluation Procedures", "Proposer is a New York State or New York City certified M/WBE", 8, "rfp_section_iii_a", "Proposals from New York State or City certified M/WBEs shall receive a point preference of 5% of the total technical points earned in the evaluation of the proposal."],
    ],
  }],
  ["ae3eade5358946dfcc8f6222dde8a60f37950071c364dedbe6e8f9c350304da4", {
    template: "meridian_addendum_1.v1",
    amendment: true,
    sections: [
      ["addendum-1-mwbe-goals", "Pre-proposal presentation: M/WBE Participation Goals", ["participation_plan"], [40, 40], "M/WBE PARTICIPATION GOALS"],
    ],
    rules: [
      ["mwbe-participation-goal", "participation_plan", "Project M/WBE participation goal", "required", "30%", "Addendum 1 pre-proposal presentation", null, 40, "addendum_1_pre_proposal_presentation", "The M/WBE goal for this project is 30%."],
    ],
  }],
  ["cea2d55be63aa85be8873cca259640ebaeeeb8626d1227cadc1fdefb8376a730", {
    template: "meridian_addendum_2.v1",
    amendment: true,
    sections: [
      ["addendum-2-notice", "Addendum 2, November 19, 2026", ["solicitation_instructions"], [1, 1], "Addendum #2"],
    ],
    rules: [
      ["mwbe-addendum-2-review", "solicitation_instructions", "Addendum 2 review", "informational", "Addendum 2 leaves the Schedule B submission requirement, technical-point preference, participation goal, and PASSPort tab reference unchanged", "Reviewed the November 19, 2026 addendum, notice to proposers, and agency responses to questions", null, 1, "addendum_2_amendment_review", "Except as otherwise stated below and any previous and subsequent Addenda, the above-mentioned Solicitation remains unchanged."],
    ],
  }],
]);

const CONTRACT_ROLES = Object.freeze([
  "bid_form",
  "bond_insurance",
  "eligibility_evidence",
  "labor_compliance",
  "participation_plan",
  "proposed_agreement",
  "scope_specification",
  "solicitation_instructions",
]);

const CONTRACT_SECTIONS = Object.freeze([
  ["cover", "Cover and submission channel", ["solicitation_instructions"], "solicitation", 1, 1, "BIDS ARE TO BE SUBMITTED VIA PASSPort"],
  ["schedule-a-reference", "Schedule A: reference item requirements", ["bond_insurance", "eligibility_evidence", "labor_compliance"], "solicitation", 2, 4, "REFERENCE ITEM REQUIREMENTS"],
  ["schedule-a-insurance", "Schedule A: insurance types and limits", ["bond_insurance"], "solicitation", 5, 10, "Types of Insurance"],
  ["insurance-certificates", "Certificates of insurance and broker certification", ["bond_insurance", "bid_form"], "solicitation", 11, 12, "CERTIFICATES OF"],
  ["notice-vendex-fee", "Notice: VENDEX name-check fee", ["solicitation_instructions"], "solicitation", 13, 13, "Procurement Policy Board Rule 2-08(f)(2)"],
  ["notice-subcontractor-reporting", "Notice to bidders: subcontractor reporting", ["labor_compliance"], "solicitation", 14, 14, "NOTICE TO BIDDERS"],
  ["mwbe-notice", "M/WBE participation notice", ["participation_plan"], "solicitation", 15, 24, "PARTICIPATION BY MINORITY"],
  ["notices-whistleblower-doi", "Notices: whistleblower protection and DOI reporting", ["labor_compliance"], "solicitation", 25, 28, "NOTICE TO BIDDERS, PROPOSERS"],
  ["essta-rider", "Earned Safe and Sick Time Act contract rider", ["labor_compliance"], "solicitation", 29, 34, "CONTRACT RIDER"],
  ["bid-book", "Part I: bid book (terms, conditions, affirmations)", ["solicitation_instructions", "bid_form"], "solicitation", 35, 51, "PART I – BID BOOK"],
  ["general-specifications", "Part I-D: general specifications", ["scope_specification"], "solicitation", 52, 66, "GENERAL SPECIFICATIONS"],
  ["agreement", "Part II: supply and service contract (proposed terms)", ["proposed_agreement"], "proposed", 67, 141, "SUPPLY AND SERVICE CONTRACT"],
  ["prevailing-wage-schedule", "Comptroller's prevailing wage schedule (reference)", ["labor_compliance"], "solicitation", 142, 237, "PREVAILING WAGE SCHEDULE"],
].map(([id, label, roles, standing, first, last, anchor]) => Object.freeze({
  id,
  label,
  roles: Object.freeze(roles),
  standing,
  pdf_pages: Object.freeze([first, last]),
  anchor,
})));

const OPENING_EVENTS = Object.freeze([
  {
    id: "response-deadline",
    type: "response_deadline",
    local: "2026-11-09T14:00:00",
    timezone: "America/New_York",
    pdf_page: 1,
    excerpt: "Bids are due by November 9th, 2026 @ 2:00PM.",
  },
  {
    id: "bid-opening",
    type: "bid_opening",
    local: "2026-11-09T15:00:00",
    timezone: "America/New_York",
    mode: "remote (Microsoft Teams); in-person prohibited",
    pdf_page: 1,
    excerpt: "The Bid Opening will be conducted via Microsoft Teams at 3:00PM on November 9th, 2026. In-person",
  },
]);

const FACT_RULES = Object.freeze([
  ["opening-logon-test", "event_notice", "Teams logon test window", "informational", "2:45 PM on the opening day", "stated courtesy window", "not a deadline", 1, "opening_text", "open the Microsoft TEAMS portal at 2:45PM"],
  ["questions-channel", "event_notice", "Where to ask questions", "informational", "PASSPort “Discussion with Buyer” forum", "stated instruction", "no question deadline is stated", 1, "opening_text", "All questions must be submitted in the “Discussion with Buyer” forum in PASSPort."],
  ["bid-bond", "bond_insurance", "Bid bond", "not_applicable", null, "N/A box marked", null, 2, "schedule_a_checkbox", ["Bid Bond ☒ N/A or ☐___% of Total Bid Price", "Bid Bond ☒N/A or ☐__% of Total Bid Price"]],
  ["bid-security", "bond_insurance", "Bid security", "not_applicable", null, "N/A box marked", null, 2, "schedule_a_checkbox", ["Bid Security ☒N/A or ☐__% of Total Bid Price", "Bid Bond ☒N/A or ☐__% of Total Bid Price ☒ N/A or ☐___% of Total Bid Price"]],
  ["performance-bond", "bond_insurance", "Performance bond", "not_applicable", null, "N/A box marked", null, 2, "schedule_a_checkbox", "Performance Bond ☒N/A or ☐"],
  ["payment-bond", "bond_insurance", "Payment bond", "not_applicable", null, "N/A box marked", null, 2, "schedule_a_checkbox", "Payment Bond ☒N/A or ☐"],
  ["period-of-performance", "scope_specification", "Period of performance (term of contract)", "required", "5 Years from the Order to Work Date", "stated contract term", null, 2, "schedule_a_text", ["Period of Performance (Term 5 Years from the Order to Work Date of Contract)", "5 Years from the Order to Work Date"], { article: "Article 6 of Agreement" }],
  ["damage-claims", "scope_specification", "Damage claims repair window", "required", "All damages shall be repaired within 2 weeks", "stated requirement", "Agency may withhold payment on outstanding invoices until damage rectifications are met", 2, "schedule_a_text", "All damages shall be repaired within 2 weeks. Agency reserves the right to withhold payment on all outstanding invoices until all damage rectifications are met.", { article: "Article 16 of Detailed Specifications" }],
  ["subcontracting", "scope_specification", "Subcontracting", "conditional", "No Subcontracting unless approved by the ACCO", "stated restriction", "requires prior ACCO approval", 3, "schedule_a_text", "No Subcontracting unless approved by the ACCO", { article: "Article 6 of Detailed Specifications" }],
  ["retained-percentage", "bond_insurance", "Retained percentage", "not_applicable", null, "N/A box marked", null, 3, "schedule_a_checkbox", "Retained Percentage ☒N/A ☐___%"],
  ["maintenance-guaranty-security", "bond_insurance", "Maintenance and guaranty security", "conflicting", null, "both N/A and an alternative are marked", null, 3, "schedule_a_checkbox", ["Maintenance and Guaranty ☒N/A ☒ ___% of Total Contract Amount Security", "Security ☒N/A ☒ ___% of Total Contract Amount"]],
  ["guaranty-period", "bond_insurance", "Guaranty period", "required", "1 Year(s)", "N/A unmarked; value entered", null, 3, "schedule_a_checkbox", "Guaranty Period ☐N/A or 1 Year(s)"],
  ["partial-payment", "pricing_schedule", "Partial payment", "informational", "Will Be Allowed", "contract term marked", null, 3, "schedule_a_checkbox", "Partial Payment ☒ Will Be Allowed ☐ Will Not Be Allowed"],
  ["liquidated-damages", "pricing_schedule", "Liquidated damages", "conditional", ["$100/day after 2 business days to complete incomplete or unsatisfactory work", "$100/day per incident for failure to respond to a work order within 2 business days", "$75/hr for failure to respond to an emergency work order within 4 hours", "$100/day for failure to respond to a routine repair request within 2 business days"], "stated liquidated-damages schedule", "assessed on non-response or incomplete/unsatisfactory work", 3, "schedule_a_text", ["$100 per day/incident for failure to respond to a work order within two business days. $75 Per Hour for failure to respond to an emergency work order within 4 hours $100 per day if Contractor fails to respond to a routine (non-emergency) repair service request within two business days.", "$100 per day/incident for failure to respond to a work order within two business days."], { article: "Article 8 of Agreement; Article 7 & Article 8 of Detailed Specifications" }],
  ["labor-law", "labor_compliance", "Labor law and living wage requirements", "required", "New York Labor Law § 220 (prevailing wage)", "one option marked", null, 4, "schedule_a_checkbox", ["☐N/A -Electrician ☒NY LABOR LAW 220 -Plumber ☐NY Labor Law 230 ☐Living Wage", "☐N/A ☒NY LABOR LAW 220 ☐NY Labor Law 230 ☐Living Wage"], { anticipated_trades: ["Field Engineer", "Electrician", "Plumber"] }],
  ["insurance-commercial-general-liability", "bond_insurance", "Commercial General Liability", "required", ["$ 1,000,000.00 per occurrence", "$ 2,000,000.00 aggregate"], "marked box means required (page 5 legend)", null, 5, "schedule_a_insurance_checkbox", "☒Commercial General Liability", { article: "Art. 15(II)(A)" }],
  ["insurance-workers-compensation", "bond_insurance", "Workers’ Compensation", "required", ["Statutory"], "marked box means required (page 5 legend)", null, 6, "schedule_a_insurance_checkbox", "☒Workers’ Compensation", { article: "Art. 15(I)" }],
  ["insurance-disability-benefits", "bond_insurance", "Disability Benefits Insurance", "required", ["Statutory"], "marked box means required (page 5 legend)", null, 6, "schedule_a_insurance_checkbox", "☒Disability Benefits Insurance", { article: "Art. 15(I)" }],
  ["insurance-employers-liability", "bond_insurance", "Employers’ Liability", "required", ["Statutory"], "marked box means required (page 5 legend)", null, 6, "schedule_a_insurance_checkbox", "☒Employers’ Liability", { article: "Art. 15(I)" }],
  ["insurance-jones-act", "bond_insurance", "Jones Act", "not_applicable", null, "box unmarked", null, 6, "schedule_a_insurance_checkbox", "☐Jones Act", { article: "Art. 15(II)(F)" }],
  ["insurance-longshore-harbor-workers", "bond_insurance", "U.S. Longshoremen’s and Harbor", "not_applicable", null, "box unmarked", null, 6, "schedule_a_insurance_checkbox", "☐U.S. Longshoremen’s and Harbor", { article: "Art. 15(II)(F)" }],
  ["insurance-commercial-auto-liability", "bond_insurance", "Commercial Auto Liability", "required", ["$1,000,000.00 per accident combined single limit"], "marked box means required (page 5 legend)", null, 6, "schedule_a_insurance_checkbox", "☒ Commercial Auto Liability", { article: "Art. 15(II)(B)" }],
  ["insurance-contractors-pollution-liability", "bond_insurance", "Contractors Pollution Liability", "not_applicable", null, "box unmarked", null, 7, "schedule_a_insurance_checkbox", "☐Contractors Pollution Liability", { article: "Art. 15(II)(F)" }],
  ["insurance-marine-protection-indemnity", "bond_insurance", "Marine Protection and Indemnity", "not_applicable", null, "box unmarked", null, 8, "schedule_a_insurance_checkbox", "☐ Marine Protection and Indemnity", { article: "Art. 15(II)(F)" }],
  ["insurance-hull-machinery", "bond_insurance", "Hull and Machinery Insurance", "not_applicable", null, "box unmarked", null, 8, "schedule_a_insurance_checkbox", "☐ Hull and Machinery Insurance", { article: "Art. 15(II)(F)" }],
  ["insurance-marine-pollution-liability", "bond_insurance", "Marine Pollution Liability", "not_applicable", null, "box unmarked", null, 8, "schedule_a_insurance_checkbox", "☐ Marine Pollution Liability", { article: "Art. 15(II)(F)" }],
  ["insurance-professional-liability", "bond_insurance", "Professional Liability Insurance", "not_applicable", null, "box unmarked", null, 8, "schedule_a_insurance_checkbox", "☐ Professional Liability Insurance", { article: "Art. 15(II)(C)" }],
  ["insurance-personal-property", "bond_insurance", "Personal Property Insurance", "not_applicable", null, "box unmarked", null, 9, "schedule_a_insurance_checkbox", "☐ Personal Property Insurance", { article: "Art. 15(II)(F)" }],
  ["experience-three-years", "eligibility_evidence", "Contractor experience", "required", "At least 3 years testing, maintaining and repairing the named systems", "stated requirement", "joint venture: at least one member meets it", 2, "schedule_a_text", "at least 3 years of experience"],
  ["client-references", "eligibility_evidence", "Client references", "required", "Names and contacts of at least two client organizations", "stated requirement", "before award, not with the bid", 2, "schedule_a_text", "Prior to award, the Contractor must submit the names and contact information of at least two (2) client organizations"],
  ["mwbe-waiver-deadline", "participation_plan", "M/WBE goal waiver request", "conditional", "7 calendar days before bids are due", "stated rule", "only if participation goals are set on Schedule B, which this book does not contain", 19, "participation_notice_text", "no later than seven (7) calendar days prior to the date and time the bids"],
  ["mwbe-goals", "participation_plan", "M/WBE participation goals", "unknown", null, "goals are set on Schedule B; Schedule B is not in this document", null, 16, "participation_notice_text", "are set forth on Schedule B, Part 1"],
  ["submission-channel", "solicitation_instructions", "How to submit", "required", "PASSPort only; no paper bids", "stated instruction", null, 1, "cover_text", "BIDS ARE TO BE SUBMITTED VIA PASSPort – the City’s digital Procurement and Sourcing Solutions Portal NO PAPER BIDS WILL BE ACCEPTED!"],
]);

const TOC_ABSTENTIONS = Object.freeze([
  ["pre-bid-conference", "Pre-Bid Conference (Optional)"],
  ["site-visit", "Site Visit"],
  ["bid-security-toc", "Bid Security"],
  ["performance-bond-toc", "Performance Bond"],
]);

const ABSTENTION_ROLES = Object.freeze({
  "pre-bid-conference": "solicitation_instructions",
  "site-visit": "solicitation_instructions",
  "bid-security-toc": "bond_insurance",
  "performance-bond-toc": "bond_insurance",
  "response-deadline-changed-date": "event_notice",
  "bid-opening-changed-date": "event_notice",
  "questions-deadline-changed-date": "event_notice",
  "pre-bid-conference-changed-date": "event_notice",
  "site-visit-changed-date": "event_notice",
});

function normalizedText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function pageIndex(pages = []) {
  return new Map((Array.isArray(pages) ? pages : []).map((page) => [page.page_number, {
    ...page,
    normalized_text: normalizedText(page.text),
  }]));
}

function citation(excerpt) {
  return {
    excerpt: excerpt ?? null,
    excerpt_sha256: excerpt == null ? null : sha256Hex(excerpt),
  };
}

function recognizeTemplate({ document = {}, pages = [], pageCount = null } = {}) {
  const index = pageIndex(pages);
  const first = index.get(1)?.normalized_text || "";
  if (pageCount === 1
    && first.includes("ATTENTION ALL PROSPECTIVE BIDDERS")
    && first.includes("84627B0012")
    && first.includes("Maintenance and Repair of Automated Logic WebCTRL and Carrier")
    && first.includes("Bid Due Date")
    && first.includes("Bid Opening")) {
    return OPENING_TEMPLATE;
  }
  const second = index.get(2)?.normalized_text || "";
  if (pageCount === 237
    && /V\.\s*7-3-25/.test(first)
    && first.includes("PIN # 84627B0012")
    && first.includes("BIDS ARE TO BE SUBMITTED VIA PASSPort")
    && second.includes("SUPPLY AND SERVICE CONTRACT")
    && second.includes("SCHEDULE A")
    && second.includes("REFERENCE ITEM REQUIREMENTS")) {
    return CONTRACT_TEMPLATE;
  }
  return null;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match an excerpt against normalized page text, tolerating mid-word kerning
 * spaces emitted by pure-Python extractors (e.g. "Comm ercial", "Novem ber")
 * while always returning the verbatim matched substring from the page text.
 */
function findVerbatimExcerpt(text, matcher) {
  if (!text || !matcher) return null;
  if (Array.isArray(matcher)) {
    for (const candidate of matcher) {
      const hit = findVerbatimExcerpt(text, candidate);
      if (hit) return hit;
    }
    return null;
  }
  if (matcher instanceof RegExp) {
    const match = text.match(matcher);
    return match ? match[0] : null;
  }
  const needle = String(matcher);
  if (text.includes(needle)) return needle;
  const compact = needle.replace(/\s+/g, "");
  if (!compact) return null;
  const pattern = [...compact].map(escapeRegex).join("\\s*");
  const match = text.match(new RegExp(pattern));
  return match ? match[0] : null;
}

function eventFromRule(rule, index) {
  const text = index.get(rule.pdf_page)?.normalized_text || "";
  const matched = findVerbatimExcerpt(text, rule.excerpt);
  if (!matched) return null;
  const base = {
    id: rule.id,
    type: rule.type,
    local: rule.local,
    timezone: rule.timezone,
  };
  if (rule.mode) base.mode = rule.mode;
  return Object.freeze({ ...base, pdf_page: rule.pdf_page, ...citation(matched) });
}

function factFromRule(rule, index, { exactExcerpt = false } = {}) {
  const [id, role, subject, applicability, value, basis, condition, pdfPage, ruleName, excerpt, extras = {}] = rule;
  const text = index.get(pdfPage)?.normalized_text || "";
  const matched = exactExcerpt ? (text.includes(excerpt) ? excerpt : null) : findVerbatimExcerpt(text, excerpt);
  if (!matched) return null;
  const fact = { id, role, subject };
  if (extras.article) fact.article = extras.article;
  Object.assign(fact, { applicability, value, basis, condition, pdf_page: pdfPage, rule: ruleName });
  if (extras.anticipated_trades) fact.anticipated_trades = Object.freeze([...extras.anticipated_trades]);
  return Object.freeze({ ...fact, ...citation(matched) });
}

function otherInsuranceFact(index) {
  const text = index.get(10)?.normalized_text || "";
  const count = (text.match(/\[OTH\s*ER\]/g) || []).length;
  if (count !== 2) return null;
  const hasCheckedBox = text.includes("☒");
  const templatePrompt = findVerbatimExcerpt(
    text,
    "(a) check the box and fill in the type of insurance in left-hand column",
  );
  if (!hasCheckedBox && templatePrompt) {
    return Object.freeze({
      id: "insurance-other-template-p10",
      role: "bond_insurance",
      subject: "Other insurance (blank template slots)",
      article: "Art. 15(II)(F)",
      applicability: "not_applicable",
      value: null,
      basis: "2 unchecked [OTHER] template slots with blank agency instructions",
      condition: null,
      pdf_page: 10,
      rule: "schedule_a_insurance_checkbox",
      ...citation(templatePrompt),
    });
  }
  return Object.freeze({
    id: "insurance-unlabelled-p10",
    role: "bond_insurance",
    subject: "Checkbox without a recoverable label",
    applicability: "unknown",
    value: null,
    basis: "2 box(es) whose label is not in the text layer",
    condition: "inspect the PDF page",
    pdf_page: 10,
    rule: "schedule_a_insurance_checkbox",
    ...citation(null),
  });
}

function contractProjection(index) {
  const facts = FACT_RULES.slice(2).map((rule) => factFromRule(rule, index)).filter(Boolean);
  const otherInsurance = otherInsuranceFact(index);
  if (otherInsurance) {
    const personalPropIdx = facts.findIndex((fact) => fact.id === "insurance-personal-property");
    const insertAt = personalPropIdx >= 0 ? personalPropIdx + 1 : facts.length;
    facts.splice(insertAt, 0, otherInsurance);
  }

  const tocText = index.get(36)?.normalized_text || "";
  const abstentions = TOC_ABSTENTIONS.flatMap(([id, excerpt]) => {
    const matched = findVerbatimExcerpt(tocText, excerpt);
    return matched
      ? [Object.freeze({
        id,
        pdf_page: 36,
        reason: "table-of-contents heading; keyword is not a requirement",
        creates_task: false,
        ...citation(matched),
      })]
      : [];
  });

  return {
    recognized_template: CONTRACT_TEMPLATE,
    roles: CONTRACT_ROLES,
    standing: "solicitation",
    evidence_role: EVIDENCE_ROLES.SOLICITATION_SCOPE,
    standing_label: STANDING_LABELS.ADVERTISED,
    container: true,
    unsectioned_pages: Object.freeze([]),
    sections: CONTRACT_SECTIONS,
    events: Object.freeze([]),
    facts: Object.freeze(facts),
    abstentions: Object.freeze(abstentions),
  };
}

function openingProjection(index) {
  return {
    recognized_template: OPENING_TEMPLATE,
    roles: Object.freeze(["event_notice"]),
    standing: "solicitation",
    evidence_role: EVIDENCE_ROLES.SOLICITATION_SCOPE,
    standing_label: STANDING_LABELS.ADVERTISED,
    container: false,
    unsectioned_pages: Object.freeze([]),
    sections: Object.freeze([]),
    events: Object.freeze(OPENING_EVENTS.map((rule) => eventFromRule(rule, index)).filter(Boolean)),
    facts: Object.freeze(FACT_RULES.slice(0, 2).map((rule) => factFromRule(rule, index)).filter(Boolean)),
    abstentions: Object.freeze([]),
  };
}

function meridianProjection(reading, index, pageCount) {
  const sections = reading.sections.map(([id, label, roles, pdfPages, anchor]) => Object.freeze({
    id,
    label,
    roles: Object.freeze(roles),
    standing: "solicitation",
    pdf_pages: Object.freeze(pdfPages),
    anchor,
  }));
  const unsectionedPages = Array.from({ length: pageCount }, (_, index) => index + 1)
    .filter((page) => !sections.some(({ pdf_pages: [first, last] }) => first <= page && page <= last));
  return {
    recognized_template: reading.template,
    roles: Object.freeze([...new Set(sections.flatMap((section) => section.roles))]),
    standing: "solicitation",
    evidence_role: reading.amendment ? EVIDENCE_ROLES.AMENDMENT : EVIDENCE_ROLES.SOLICITATION_SCOPE,
    standing_label: reading.amendment ? STANDING_LABELS.AMENDED : STANDING_LABELS.ADVERTISED,
    container: true,
    unsectioned_pages: Object.freeze(unsectionedPages),
    sections: Object.freeze(sections),
    events: Object.freeze([]),
    facts: Object.freeze(reading.rules.map((rule) => factFromRule(rule, index, { exactExcerpt: true })).filter(Boolean)),
    abstentions: Object.freeze([]),
  };
}

function firstCaptured(match, groups) {
  const list = Array.isArray(groups) ? groups : [groups];
  for (const idx of list) {
    if (match[idx]) return match[idx];
  }
  return null;
}

/** What the general event rules read, with the page, match and printed date each came from. */
function genericEventReadings(orderedPages) {
  const readings = [];
  const seenIds = new Set();
  for (const rule of GENERIC_EVENT_RULES) {
    if (seenIds.has(rule.id)) continue;
    for (const page of orderedPages) {
      const match = rule.pattern.exec(page.normalized_text);
      if (!match || isInQuestion(page.normalized_text, match.index)) continue;
      const excerpt = match[0].trim();
      if (!excerpt || TOC_LEADER.test(excerpt)) continue;
      const raw = firstCaptured(match, rule.dateGroup);
      const local = toLocalStamp(raw, firstCaptured(match, rule.timeGroup));
      if (!local) continue;
      seenIds.add(rule.id);
      const event = Object.freeze({
        id: rule.id,
        type: rule.type,
        local,
        timezone: "America/New_York",
        mode: rule.modeOf ? rule.modeOf(match) : null,
        pdf_page: page.page_number,
        ...citation(excerpt),
      });
      readings.push({ event, page, match, raw });
      break;
    }
  }
  return readings;
}

/** Dates in an addendum: deleted wording is not read, and a text-layer page is read before an OCR one. */
function amendmentDates(orderedPages) {
  const pages = orderedPages.map(standingPage);
  const typedFirst = [...pages].sort((left, right) => Number(isOcrPage(left)) - Number(isOcrPage(right)));
  return settleNoticeDates(pages, genericEventReadings(typedFirst), { parseLocalDate, parseLocalTime });
}

const EXPLICIT_SCOPE_HEADING = /^(?:SECTION\s+[A-Z0-9]+[:.\-]+\s*)?SCOPE\s+OF\s+(?:WORK|SERVICES)\b/i;

function explicitScopeSection(pages) {
  const ordered = [...pages].sort((left, right) => left.page_number - right.page_number);
  for (const page of ordered) {
    const match = EXPLICIT_SCOPE_HEADING.exec(String(page.normalized_text || "").slice(0, 180));
    if (!match) continue;
    return Object.freeze({
      id: "scope-specifications",
      label: "Specifications and scope of work",
      roles: Object.freeze(["scope_specification"]),
      standing: "solicitation",
      pdf_pages: Object.freeze([page.page_number, page.page_number]),
      anchor: match[0].trim().slice(0, 80),
    });
  }
  return null;
}

function withExplicitScopeSection(sections, pages) {
  if (sections.some((section) => section.id === "scope-specifications")) return sections;
  const explicit = explicitScopeSection(pages);
  if (!explicit) return sections;
  return [...sections, explicit].sort((left, right) => left.pdf_pages[0] - right.pdf_pages[0]);
}

function extractGenericSections(orderedPages, totalPages) {
  if (totalPages < 10) return [];
  const hits = [];
  const seen = new Set();
  for (const page of orderedPages) {
    const text = page.normalized_text;
    if (!text || TOC_LEADER.test(text)) continue;
    const head = text.slice(0, 700);
    for (const [id, label, roles, standing, pattern] of GENERIC_SECTION_PATTERNS) {
      if (seen.has(id)) continue;
      const match = pattern.exec(head);
      if (!match) continue;
      seen.add(id);
      hits.push({ id, label, roles, standing, start: page.page_number, anchor: match[0].trim().slice(0, 80) });
      break;
    }
  }
  if (hits.length < 2) return [];
  hits.sort((a, b) => a.start - b.start);
  return hits.map((hit, idx) => {
    const nextStart = hits[idx + 1]?.start;
    const end = nextStart ? Math.max(hit.start, nextStart - 1) : totalPages;
    return Object.freeze({
      id: hit.id,
      label: hit.label,
      roles: Object.freeze(hit.roles),
      standing: hit.standing,
      pdf_pages: Object.freeze([hit.start, end]),
      anchor: hit.anchor,
    });
  });
}

function genericSolicitationProjection({ document = {}, index, pageCount }) {
  const allPages = [...index.values()];
  const orderedPages = allPages
    .filter((page) => !page.ocr_required && page.normalized_text)
    .sort((left, right) => left.page_number - right.page_number);
  // An image page can still name a scope heading. The work index then abstains
  // instead of quoting text that was not read from a text layer.
  if (!orderedPages.length && !explicitScopeSection(allPages)) return null;

  const facts = [];
  const seenIds = new Set();
  for (const rule of GENERIC_CLAUSE_RULES) {
    if (seenIds.has(rule.id)) continue;
    for (const page of orderedPages) {
      const match = firstReadableMatch(rule.pattern, page, { markedRow: rule.id.startsWith("insurance-") });
      if (!match || isInQuestion(page.normalized_text, match.index)) continue;
      const excerpt = match[0].trim();
      if (!excerpt || TOC_LEADER.test(excerpt)) continue;
      const value = rule.valueOf(match);
      if (value == null) continue;
      seenIds.add(rule.id);
      facts.push(Object.freeze({
        id: rule.id,
        role: rule.role,
        subject: rule.subject,
        applicability: typeof rule.applicabilityOf === "function" ? rule.applicabilityOf(match) : rule.applicability,
        value,
        basis: typeof rule.basisOf === "function" ? rule.basisOf(match) : rule.basis,
        condition: rule.condition,
        pdf_page: page.page_number,
        locator: `generic_${rule.id.replaceAll("-", "_")}`,
        ...citation(excerpt),
      }));
      break;
    }
  }
  for (const { excerpt, ...statement } of readRequirementStatements(orderedPages, seenIds)) {
    facts.push(Object.freeze({
      ...statement,
      condition: null,
      locator: `generic_${statement.id.replaceAll("-", "_")}`,
      ...citation(excerpt),
    }));
  }
  const label = String(document?.label || "");
  const addendumMatch = ADDENDUM_LABEL.exec(label);
  const isAmendment = isAmendmentLabel(label);
  const dates = isAmendment
    ? amendmentDates(orderedPages)
    : { events: genericEventReadings(orderedPages).map(({ event }) => event), changes: [], abstentions: [] };
  const events = dates.events;
  for (const { excerpt, pdf_page, ...event } of dates.changes) {
    events.push(Object.freeze({ ...event, timezone: "America/New_York", mode: null, pdf_page, ...citation(excerpt) }));
  }
  const abstentions = dates.abstentions
    .map(({ excerpt, ...item }) => Object.freeze({ ...item, creates_task: false, ...citation(excerpt) }));
  const totalPages = Number.isInteger(pageCount) && pageCount > 0 ? pageCount : orderedPages.length;
  const sections = withExplicitScopeSection(
    extractGenericSections(orderedPages, totalPages),
    allPages,
  );
  if (!facts.length && !events.length && !sections.length && !abstentions.length) return null;

  const template = addendumMatch
    ? `nyc_solicitation_addendum_${addendumMatch[1]}.v1`
    : GENERIC_SOLICITATION_TEMPLATE;
  const unsectionedPages = Array.from({ length: totalPages }, (_, idx) => idx + 1)
    .filter((page) => !sections.some(({ pdf_pages: [first, last] }) => first <= page && page <= last));
  const roles = new Set([
    ...facts.map((fact) => fact.role),
    ...sections.flatMap((section) => section.roles),
    ...(events.length ? ["event_notice"] : []),
  ]);
  return {
    recognized_template: template,
    roles: Object.freeze([...roles].sort()),
    standing: "solicitation",
    evidence_role: isAmendment ? EVIDENCE_ROLES.AMENDMENT : EVIDENCE_ROLES.SOLICITATION_SCOPE,
    standing_label: isAmendment ? STANDING_LABELS.AMENDED : STANDING_LABELS.ADVERTISED,
    container: sections.length > 0,
    unsectioned_pages: Object.freeze(unsectionedPages),
    sections: Object.freeze(sections),
    events: Object.freeze(events),
    facts: Object.freeze(facts),
    abstentions: Object.freeze(abstentions),
  };
}

const ESTIMATE_HEADING = /^(?:engineer(?:['’]s|s)?\s+(?:estimate|cost\s+estimate|estimated\s+cost|cost)|estimated\s+(?:construction\s+cost|cost(?:\s+range|\s+estimate)?|value|procurement\s+value|contract\s+value)|project\s+(?:construction\s+)?budget|construction\s+budget|capital\s+budget|budget)\b/i;
const ESTIMATE_PRICE = /^(?:[\s:–—|.\-]+)?(?:between\s+)?(?:\$|USD\s*\$?)\s*([\d,.]+)(?:\s*(?:(?:-|–|—|to|through|and)\s*(?:\$|USD\s*\$?)?|\|\s*(?:\$|USD\s*\$?)?|\s+)([\d,.]+))?\s*(?:USD)?(?:\s+(?:per\s+year|annually|per\s+annum))?\s*[.;|]*$/i;
const POSITIVE_USD = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

const WORK_SITE_BOROUGHS = Object.freeze([
  ["staten island", "Staten Island"],
  ["brooklyn", "Brooklyn"],
  ["manhattan", "Manhattan"],
  ["queens", "Queens"],
  ["bronx", "Bronx"],
]);

const WORK_SITE_REJECT = /\b(?:bid\s*-?\s*drop|bid\s+opening|headquarters|agency\s+hq|drop-?off|mailing\s+address|bids?\s+(?:shall|must|will|are\s+to)\s+be\s+(?:delivered|mailed|submitted|received))\b/i;
const WORK_SITE_CUE = /\b(?:work\s+site|project\s+location|location\s+of\s+work|site\s+of\s+work|work\s+(?:will|shall)\s+be\s+(?:performed|located)|project\s+is\s+located)\b/i;

/**
 * Map a submission instruction to the channel the sentence actually names.
 * A paper-rejection sentence that does not name another channel stays PASSPort,
 * matching the electronic-only clause it accompanies.
 */
export function classifySubmissionChannel(value) {
  const text = String(value || "");
  if (!text.trim()) return null;
  if (/pass\s*port/i.test(text)) return "PASSPort";
  if (/paper\s+bid\s+submissions\s+are\s+not\s+acceptable/i.test(text)) return "PASSPort";
  if (/e-?mail/i.test(text)) return "Email";
  if (/agency(?:['’]s)?\s+portal/i.test(text)) return "Agency Portal";
  if (/\b(?:paper|mail(?:ed)?|by\s+mail)\b/i.test(text)) return "Paper / Mail";
  if (text === "Paper / Mail" || text === "Email" || text === "Agency Portal" || text === "PASSPort") return text;
  return null;
}

function boroughsIn(text) {
  const found = [];
  const lower = String(text || "").toLowerCase();
  for (const [needle, label] of WORK_SITE_BOROUGHS) {
    if (lower.includes(needle) && !found.includes(label)) found.push(label);
  }
  return found.sort();
}

function workSitePageRank(page) {
  const head = String(page?.normalized_text || page?.text || "").slice(0, 280);
  if (/\b(?:scope\s+of\s+(?:work|services)|project\s+description|project\s+location|location\s+of\s+work)\b/i.test(head)) return 2;
  if (page?.page_number === 1) return 1;
  return 0;
}

/**
 * One cited work location from a cover, project-description, or scope page.
 * Bid-drop, bid-opening, and agency-headquarters sentences are ignored.
 */
export function extractWorkSite(pages = [], { officialUrl = null } = {}) {
  const ranked = (Array.isArray(pages) ? pages : [])
    .map((page) => ({
      page,
      rank: workSitePageRank({ ...page, normalized_text: normalizedText(page?.text ?? page?.normalized_text) }),
    }))
    .filter((item) => item.rank > 0)
    .sort((left, right) => right.rank - left.rank || (left.page.page_number || 0) - (right.page.page_number || 0));
  const boroughs = [];
  let label = null;
  let pageNumber = null;
  for (const { page } of ranked) {
    const text = normalizedText(page?.text ?? page?.normalized_text);
    const sentences = text.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      if (!WORK_SITE_CUE.test(sentence) || WORK_SITE_REJECT.test(sentence)) continue;
      const named = boroughsIn(sentence);
      if (!named.length && !/\d{1,5}\s+[A-Za-z]/.test(sentence)) continue;
      for (const name of named) {
        if (!boroughs.includes(name)) boroughs.push(name);
      }
      if (!label) {
        label = sentence.trim().slice(0, 160);
        pageNumber = page.page_number ?? page.page ?? null;
      }
    }
    if (label) break;
  }
  if (!label || !Number.isInteger(pageNumber) || pageNumber < 1) return null;
  const base = String(officialUrl || "").split("#")[0];
  return {
    boroughs: boroughs.sort(),
    label,
    page: pageNumber,
    source_ref: base ? `${base}#page=${pageNumber}` : null,
  };
}

function attachWorkSite(projection, document, pages) {
  if ((projection.facts || []).some((fact) => fact?.id === "work-site")) return projection;
  const found = extractWorkSite(pages, { officialUrl: document?.official_url || null });
  if (!found) return projection;
  const fact = Object.freeze({
    id: "work-site",
    role: "scope_specification",
    subject: "Work site",
    applicability: "informational",
    value: Object.freeze({ boroughs: Object.freeze([...found.boroughs]), label: found.label }),
    basis: "verbatim work-site sentence on a cover or scope page",
    condition: null,
    pdf_page: found.page,
    locator: "work_site",
    source_ref: found.source_ref,
    ...citation(found.label),
  });
  const roles = new Set([...(projection.roles || []), fact.role]);
  return Object.freeze({
    ...projection,
    roles: Object.freeze([...roles].sort()),
    facts: Object.freeze([...(projection.facts || []), fact]),
  });
}

function positiveUsd(raw) {
  const digits = String(raw ?? "").replace(/^\$/, "");
  if (!POSITIVE_USD.test(digits)) return null;
  const amount = Number(digits.replaceAll(",", ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > Number.MAX_SAFE_INTEGER / 100) return null;
  return amount;
}

function estimatePair(text) {
  const parsed = String(text ?? "").trim().match(ESTIMATE_PRICE);
  if (!parsed) return null;
  const minUsd = positiveUsd(parsed[1]);
  const maxUsd = positiveUsd(parsed[2] ?? parsed[1]);
  if (minUsd == null || maxUsd == null || maxUsd < minUsd) return null;
  return { minUsd, maxUsd };
}

function looksLikeEstimateValue(text) {
  return /\$|\d|\bbetween\b/i.test(String(text ?? ""));
}

/**
 * One explicit dollar estimate or ordered range on its own line (or in the
 * next table row after its heading). Insurance limits, bonds, damages, unit
 * prices, and a second estimate abstain.
 */
export function extractExplicitCostEstimate(pages = []) {
  let found = null;
  for (const page of Array.isArray(pages) ? pages : []) {
    const pageNumber = Number.isInteger(page?.page_number) ? page.page_number : page?.page;
    const body = page?.text ?? page?.normalized_text ?? "";
    const lines = String(body).split(/[\r\n]+/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const trimmed = lines[lineIndex].trim();
      if (!trimmed) continue;
      const headingText = trimmed.replace(/^\|\s*/, "");
      const label = headingText.match(ESTIMATE_HEADING);
      if (!label) continue;
      const rest = headingText.slice(label[0].length).replace(/^[\s:–—|.\-]+/, "").trim();
      if (rest && !/^(?:between\b|\$|USD\b)/i.test(rest)) {
        // A heading-like phrase that continues with prose is not a value row.
        if (looksLikeEstimateValue(rest)) return null;
        continue;
      }
      let priceText = rest;
      let excerpt = trimmed;
      if (!priceText) {
        let nextIndex = lineIndex + 1;
        while (nextIndex < lines.length && !lines[nextIndex].trim()) nextIndex += 1;
        const nextLine = nextIndex < lines.length ? lines[nextIndex].trim() : "";
        if (!nextLine || !looksLikeEstimateValue(nextLine)) continue;
        priceText = nextLine;
        excerpt = `${trimmed} ${nextLine}`;
        lineIndex = nextIndex;
      }
      if (found) return null;
      const pair = estimatePair(priceText);
      if (!pair || !Number.isSafeInteger(pageNumber) || pageNumber < 1) return null;
      const base = String(page?.source_ref || "").split("#")[0];
      const period = /\bper\s+year\b|\bannually\b|\bper\s+annum\b/i.test(priceText) ? "per_year" : null;
      found = {
        min_usd: pair.minUsd,
        max_usd: pair.maxUsd,
        ...(period ? { period } : {}),
        page: pageNumber,
        source_ref: base ? `${base}#page=${pageNumber}` : null,
        excerpt,
      };
    }
  }
  return found;
}

function attachExplicitCostEstimate(projection, document, pages) {
  const stamped = (Array.isArray(pages) ? pages : []).map((page) => ({
    ...page,
    source_ref: page?.source_ref || document?.official_url || document?.source_ref || null,
  }));
  const found = extractExplicitCostEstimate(stamped);
  if (!found?.source_ref) return projection;
  if ((projection.facts || []).some((fact) => fact?.id === "explicit-cost-estimate")) return projection;
  const fact = Object.freeze({
    id: "explicit-cost-estimate",
    role: "solicitation_instructions",
    subject: "Explicit cost estimate",
    applicability: "informational",
    value: Object.freeze({
      min_usd: found.min_usd,
      max_usd: found.max_usd,
      ...(found.period ? { period: found.period } : {}),
    }),
    basis: "verbatim explicit dollar estimate",
    condition: null,
    pdf_page: found.page,
    locator: "explicit_cost_estimate",
    source_ref: found.source_ref,
    ...citation(found.excerpt),
  });
  const roles = new Set([...(projection.roles || []), fact.role]);
  return Object.freeze({
    ...projection,
    roles: Object.freeze([...roles].sort()),
    facts: Object.freeze([...(projection.facts || []), fact]),
  });
}

const EMPTY_PROJECTION = Object.freeze({
  recognized_template: null,
  roles: Object.freeze([]),
  standing: null,
  evidence_role: null,
  standing_label: null,
  container: false,
  unsectioned_pages: Object.freeze([]),
  sections: Object.freeze([]),
  events: Object.freeze([]),
  facts: Object.freeze([]),
});

function emptyProjection(id, reason) {
  return {
    ...EMPTY_PROJECTION,
    abstentions: Object.freeze([Object.freeze({ id, pdf_page: null, reason, creates_task: false, ...citation(null) })]),
  };
}

// A price cell can match a clause pattern, so the clause rules never see cells.
const SPREADSHEET_PROJECTION = Object.freeze(emptyProjection(
  "spreadsheet-not-projected",
  "file is a spreadsheet; its cells were read and not interpreted",
));

/** Pages in one published row. A row without a unit is an older PDF row; sheets and Word files are not pages. */
export function pagesInRow(row) {
  return (row?.page_unit ?? "pages") === "pages" && Number.isInteger(row?.page_count) ? row.page_count : 0;
}

/** Read one extracted document without OCR, models, or publisher requests. */
export function readNavigatorDocumentFacts({ document = {}, pages = [], pageCount = document.page_count ?? null, sha256 = document.sha256 } = {}) {
  const index = pageIndex(pages);
  const meridian = MERIDIAN_READINGS.get(sha256);
  if (meridian) return Object.freeze(meridianProjection(meridian, index, pageCount));
  const recognizedTemplate = recognizeTemplate({ document, pages, pageCount });
  const projection = recognizedTemplate === CONTRACT_TEMPLATE
    ? contractProjection(index)
    : recognizedTemplate === OPENING_TEMPLATE
      ? openingProjection(index)
      : genericSolicitationProjection({ document, index, pageCount })
        || emptyProjection("unrecognized-template", "document template is not recognized; no positive facts emitted");
  return Object.freeze(attachWorkSite(attachExplicitCostEstimate(projection, document, pages), document, pages));
}

/** Items matched by id: every text-layer item as it was, then the ones only OCR text yields. */
function withOcrOnlyItems(textLayer = [], full = []) {
  const known = new Set(textLayer.map((item) => item.id));
  const added = full.filter((item) => !known.has(item.id))
    .map((item) => Object.freeze({ ...item, text_source: "ocr" }));
  return { added, items: added.length ? Object.freeze([...textLayer, ...added]) : textLayer };
}

/**
 * Read a document that has OCR-applied pages twice, with and without the OCR
 * text, so that OCR adds items and never changes or removes a text-layer one.
 */
function readWithOcrAdditions({ pages, ocrAppliedPages, ...input }) {
  const applied = new Set(ocrAppliedPages);
  const textLayer = readNavigatorDocumentFacts({
    ...input,
    pages: pages.map((page) => (applied.has(page.page_number)
      ? { ...page, text: page.text_layer_text ?? "", ocr_required: true, ocr_attempted: false }
      : page)),
  });
  const full = readNavigatorDocumentFacts({ ...input, pages });
  const facts = withOcrOnlyItems(textLayer.facts, full.facts);
  const events = withOcrOnlyItems(textLayer.events, full.events);
  const sections = withOcrOnlyItems(textLayer.sections, full.sections);
  // The document-level labels come from the text layer whenever it recognized the document.
  const labels = textLayer.recognized_template ? textLayer : full;
  const abstentions = withOcrOnlyItems(textLayer.abstentions, full.abstentions).items
    .filter((item) => item.id !== "unrecognized-template" || !labels.recognized_template);
  const roles = new Set([
    ...textLayer.roles,
    ...facts.added.map((fact) => fact.role),
    ...sections.added.flatMap((section) => section.roles),
    ...(events.added.length ? ["event_notice"] : []),
  ]);
  return Object.freeze({
    ...labels,
    roles: roles.size > textLayer.roles.length ? Object.freeze([...roles].sort()) : textLayer.roles,
    container: textLayer.container || full.container,
    unsectioned_pages: Object.freeze(labels.unsectioned_pages.filter((page) => (
      !sections.added.some(({ pdf_pages: [first, last] }) => first <= page && page <= last)
    ))),
    sections: sections.added.length
      ? Object.freeze([...sections.items].sort((left, right) => left.pdf_pages[0] - right.pdf_pages[0]))
      : sections.items,
    events: events.items,
    facts: facts.items,
    abstentions: Object.freeze(abstentions),
  });
}

/**
 * An extraction with OCR still to run, or whose label kept OCR from running,
 * shares its key with the finished one, so neither it nor its reading is kept.
 */
export function isProvisionalExtraction(extraction) {
  const givenUp = new Set(extraction?.ocr_given_up_pages || []);
  const stillRequired = (extraction?.ocr_required_pages || []).filter((page) => !givenUp.has(page));
  return Boolean(extraction?.ocr_pending_pages?.length || extraction?.ocr_label_skipped || stillRequired.length);
}

export function navigatorDocumentFactsProjectionKey(extractionKey = {}) {
  return JSON.stringify([
    extractionKey.sha256,
    extractionKey.extractor,
    extractionKey.pdf_library,
    extractionKey.ontology_version,
    NAVIGATOR_DOCUMENT_FACTS_ONTOLOGY_VERSION,
    NAVIGATOR_DOCUMENT_FACTS_VERSION,
  ]);
}

function projectionCacheKey(extractionKey = {}) {
  return navigatorDocumentFactsProjectionKey(extractionKey);
}

function ensureFactsState(state) {
  if (!(state.fact_projections instanceof Map)) state.fact_projections = new Map();
  if (!Number.isInteger(state.fact_projection_runs)) state.fact_projection_runs = 0;
  if (!Number.isInteger(state.fact_cache_hits)) state.fact_cache_hits = 0;
}

function roleMetrics(projection) {
  const counts = new Map();
  for (const fact of projection.facts) {
    const current = counts.get(fact.role) || { role: fact.role, fact_count: 0, required_count: 0, abstention_count: 0 };
    current.fact_count += 1;
    if (fact.applicability === "required") current.required_count += 1;
    counts.set(fact.role, current);
  }
  for (const abstention of projection.abstentions) {
    const role = ABSTENTION_ROLES[abstention.id] || "unclassified";
    const current = counts.get(role) || { role, fact_count: 0, required_count: 0, abstention_count: 0 };
    current.abstention_count += 1;
    counts.set(role, current);
  }
  return Object.freeze([...counts.values()]
    .map((row) => Object.freeze({ ...row, denominator: row.fact_count + row.abstention_count }))
    .sort((left, right) => left.role.localeCompare(right.role)));
}

/** Cache the deterministic reading by source hash, parser, library, and ontologies. */
export function projectNavigatorDocumentFacts({
  document,
  extraction,
  state,
  nowMilliseconds = () => performance.now(),
} = {}) {
  if (!extraction?.extraction_key) throw new Error("extraction.extraction_key is required");
  if (!state || typeof state !== "object") throw new Error("state is required");
  ensureFactsState(state);
  const cacheKey = projectionCacheKey(extraction.extraction_key);
  const started = nowMilliseconds();
  const provisional = isProvisionalExtraction(extraction);
  const cached = provisional ? undefined : state.fact_projections.get(cacheKey);
  const ocrAppliedPages = extraction.ocr_applied_pages || [];
  const input = {
    document,
    pages: extraction.pages,
    pageCount: extraction.page_count,
    sha256: extraction.extraction_key.sha256,
  };
  const read = () => {
    if (extraction.file_kind === "spreadsheet") return SPREADSHEET_PROJECTION;
    return ocrAppliedPages.length ? readWithOcrAdditions({ ...input, ocrAppliedPages }) : readNavigatorDocumentFacts(input);
  };
  const projection = cached?.projection || read();
  const cacheHit = Boolean(cached);
  if (cacheHit) state.fact_cache_hits += 1;
  else state.fact_projection_runs += 1;
  const storedBytes = cached?.stored_bytes ?? Buffer.byteLength(JSON.stringify(projection));
  if (!cached && !provisional) state.fact_projections.set(cacheKey, Object.freeze({ cache_key: cacheKey, projection, stored_bytes: storedBytes }));
  const latencyMs = Math.max(0, nowMilliseconds() - started);
  const receipt = Object.freeze({
    rules_version: NAVIGATOR_DOCUMENT_FACTS_VERSION,
    ontology_version: NAVIGATOR_DOCUMENT_FACTS_ONTOLOGY_VERSION,
    cache_key: cacheKey,
    cache_hit: cacheHit,
    latency_ms: latencyMs,
    stored_bytes: cacheHit ? 0 : storedBytes,
    projection_bytes: storedBytes,
    model_calls: 0,
    ocr_pages_selected: ocrAppliedPages.length,
    section_count: projection.sections.length,
    event_count: projection.events.length,
    fact_count: projection.facts.length,
    abstention_count: projection.abstentions.length,
    per_role: roleMetrics(projection),
  });
  return Object.freeze({ projection, receipt });
}

/** Aggregate stable coverage and cost measurements for a manifest/build receipt. */
export function summarizeNavigatorDocumentFacts(rows = []) {
  const receipts = rows.map((row) => row.reading_receipt).filter(Boolean);
  const roles = new Map();
  for (const receipt of receipts) {
    for (const role of receipt.per_role || []) {
      const current = roles.get(role.role) || { role: role.role, fact_count: 0, required_count: 0, abstention_count: 0, denominator: 0 };
      for (const field of ["fact_count", "required_count", "abstention_count", "denominator"]) current[field] += role[field];
      roles.set(role.role, current);
    }
  }
  return Object.freeze({
    documents: rows.length,
    pages: rows.reduce((sum, row) => sum + pagesInRow(row), 0),
    sectioned_pages: rows.reduce((sum, row) => (
      sum + (row.sections?.length && row.unsectioned_pages?.length === 0 ? pagesInRow(row) : 0)
    ), 0),
    sections: rows.reduce((sum, row) => sum + (row.sections?.length || 0), 0),
    events: rows.reduce((sum, row) => sum + (row.events?.length || 0), 0),
    facts: rows.reduce((sum, row) => sum + (row.facts?.length || 0), 0),
    abstentions: rows.reduce((sum, row) => sum + (row.abstentions?.length || 0), 0),
    model_calls: receipts.reduce((sum, receipt) => sum + receipt.model_calls, 0),
    ocr_pages_selected: receipts.reduce((sum, receipt) => sum + receipt.ocr_pages_selected, 0),
    latency_ms: receipts.reduce((sum, receipt) => sum + receipt.latency_ms, 0),
    stored_bytes: receipts.reduce((sum, receipt) => sum + receipt.stored_bytes, 0),
    cache_hits: receipts.filter((receipt) => receipt.cache_hit).length,
    cache_misses: receipts.filter((receipt) => !receipt.cache_hit).length,
    per_role: Object.freeze([...roles.values()].sort((left, right) => left.role.localeCompare(right.role)).map(Object.freeze)),
  });
}
