/**
 * Requirement rules for marked form lines and labelled sentences.
 *
 * Each rule collects every statement in the document. Statements that disagree
 * produce nothing, a text-layer statement is used before an OCR one, and a form
 * whose boxes cannot be decided silences the sentences about the same subject.
 */
import { isOcrPage, readFormOptions } from "./form_marks.mjs";

const REQUIRED_OPTIONS = Object.freeze([
  { id: "not_applicable", label: "Not\\s+Required" },
  { id: "required", label: "Required" },
]);
const CONFERENCE_OPTIONS = Object.freeze([
  { id: "not_mandatory", label: "Non-?\\s?Mandatory" },
  { id: "mandatory", label: "Mandatory" },
  { id: "optional", label: "Optional" },
  { id: "none", label: "None" },
]);
const CONFERENCE_READINGS = Object.freeze({
  mandatory: { applicability: "required", value: "Mandatory" },
  optional: { applicability: "informational", value: "Optional" },
  not_mandatory: { applicability: "informational", value: "Not mandatory" },
  none: { applicability: "not_applicable", value: "None" },
});

const NUMBER_WORDS = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20,
});
const NUMBER = `(?:(${Object.keys(NUMBER_WORDS).join("|")})\\s*)?(?:\\(?(\\d{1,2})\\)?)?`;
const MONTH_DATE = "(?:January|February|March|April|May|June|July|August|September|October|November|December)\\s+\\d{1,2},?\\s+20\\d{2}";
const MWBE = "M\\/?WBE";
const PERCENT = "(?<![\\d.])(\\d{1,3})\\s*%";

function matches(source, page) {
  return [...page.normalized_text.matchAll(new RegExp(source, "gi"))];
}

/** The words of the same sentence that come before `index`. */
function sentenceBefore(text, index) {
  return /[^.;:•]*$/.exec(text.slice(Math.max(0, index - 200), index))[0];
}

function isConditional(text, index) {
  return /\b(?:if|when|where|whether|unless|case|event|extent|provided|no|neither|such)\b/i.test(sentenceBefore(text, index));
}

/** In a question-and-answer document, a bidder's question is not the agency's statement. */
export function isInQuestion(text, index) {
  const marker = [...text.slice(0, index).matchAll(/\b(Question|Answer|Response)\b\s*#?\s*\d*\s*[:–-]/gi)].at(-1);
  return Boolean(marker) && /^question$/i.test(marker[1]);
}

function hit(page, match, reading) {
  return { page, start: match.index, end: match.index + match[0].length, ...reading };
}

/** Decided and undecided option groups that follow `heading` on text-layer pages. */
function formReadings(pages, heading, options, readingOf) {
  const hits = [];
  let undecided = false;
  for (const page of pages) {
    if (isOcrPage(page)) continue;
    for (const match of matches(heading, page)) {
      const optionStart = match.index + match[0].length;
      const form = readFormOptions(page.normalized_text.slice(optionStart), options);
      if (!form.marked) continue;
      if (!form.option) {
        undecided = true;
        continue;
      }
      const optionEnd = optionStart + form.end;
      const { detail = 0, ...reading } = readingOf(form.option, page.normalized_text.slice(optionEnd));
      hits.push({ page, start: match.index, end: optionEnd + detail, ...reading });
    }
  }
  return { hits, undecided };
}

const requiredReading = (option) => ({
  applicability: option,
  value: option === "required" ? "Required" : "Not required",
});

const FULL_AMOUNT = /^\s*(\d{1,3})\s*%\s+Perf\s?ormance\s+and\s+Payment\s+Bonds\s+f\s?or\s+the\s+f\s?ull\s+amount\s+of\s+the\s+bid\b/i;

function bondFormReading(option, following) {
  const amount = option === "required" ? FULL_AMOUNT.exec(following) : null;
  return amount ? { applicability: option, value: `${Number(amount[1])}% of Bid`, detail: amount[0].length } : requiredReading(option);
}

function percentReading(percent, base) {
  const number = Number(percent);
  if (number > 100) return null;
  if (number === 0) return { applicability: "not_applicable", value: "Not required" };
  const of = base ? ` of ${/contract/i.test(base) ? "Contract" : "Bid"}` : "";
  return { applicability: "required", value: `${number}%${of}` };
}

const BONDS = "Performance\\s+(?:and|&)\\s+Payment\\s+Bonds?";
const BOND_ROW_TAIL = "\\s+The\\s+Contractor\\s+shall\\s+obtain\\s+performance\\s+and\\s+payment\\s+bonds\\s+in\\s+the\\s+amount\\s+indicated";

function bondSentences(page) {
  const text = page.normalized_text;
  const sentences = matches(`${BONDS}\\s+(?:are|is)\\s+(not\\s+)?required\\b(\\s*(?:[.;•]|$))?`, page)
    .filter((match) => !isConditional(text, match.index) && !isInQuestion(text, match.index))
    // "Required for all task orders" has no value to publish, but it disagrees with an "N/A" row.
    .map((match) => hit(page, match, match[2] == null
      ? { applicability: "qualified", value: null }
      : requiredReading(match[1] ? "not_applicable" : "required")));
  const amounts = [
    ...matches(`${PERCENT}\\s+${BONDS}\\s+for\\s+the\\s+full\\s+amount\\s+of\\s+the\\s+(bid|contract)\\b`, page),
    ...matches(`${PERCENT}(?:\\s+of\\s+the\\s+(bid|contract)\\s+(?:amount|price))?\\s+${BONDS}${BOND_ROW_TAIL}`, page),
    ...matches(`${BONDS}\\s+${PERCENT}\\s+of\\s+(?:the\\s+)?(?:total\\s+)?(bid|contract)\\b(?=(?:\\s+(?:amount|price))?${BOND_ROW_TAIL})`, page),
  ].filter((match) => !isConditional(text, match.index))
    .map((match) => {
      const reading = percentReading(match[1], match[2]);
      return reading && hit(page, match, reading);
    });
  const securityRows = matches(`Payment\\s+Security\\s+Required\\s+Payment\\s+Bond\\s+${PERCENT}\\s+of\\s+the\\s+(Contract)\\s+Price\\s+Performance\\s+Security\\s+Required\\s+Performance\\s+Bond\\s+\\1\\s*%\\s+of\\s+the\\s+Contract\\s+Price`, page)
    .map((match) => percentReading(match[1], match[2]) && hit(page, match, percentReading(match[1], match[2])));
  const notApplicable = matches(`${BONDS}\\s+N\\/A(?=${BOND_ROW_TAIL})`, page)
    .map((match) => hit(page, match, requiredReading("not_applicable")));
  return [...sentences, ...amounts, ...securityRows, ...notApplicable].filter(Boolean);
}

function bidSecuritySentences(page) {
  return matches("Bid\\s+(?:bond|security)(?:\\s+\\(or\\s+bid\\s+(?:bond|security)\\))?\\s+(?:is|are)\\s+not\\s+required(?=\\s*(?:[.;•]|$))", page)
    .filter((match) => !isConditional(page.normalized_text, match.index) && !isInQuestion(page.normalized_text, match.index))
    .map((match) => hit(page, match, requiredReading("not_applicable")));
}

const THIS_CONTRACT = /\b(?:for|on|of)\s+this\s+(?:contract|project|solicitation|procurement)\b|\b(?:this|the)\s+(?:contract|project|solicitation)\s+has\b/i;

function mwbeGoalSentences(page) {
  const text = page.normalized_text;
  return [
    ...matches(`${PERCENT}\\s+(?:disaggregated\\s+)?${MWBE}\\s+(?:participation\\s+|utilization\\s+|subcontracting\\s+)?goals?\\b[^.•]{0,80}`, page)
      .filter((match) => THIS_CONTRACT.test(sentenceBefore(text, match.index) + match[0])),
    ...matches(`${MWBE}\\s+(?:utilization|subcontracting|participation)\\s+goal(?:\\s+for\\s+this\\s+(?:contract|project|solicitation))?\\s+is\\s+${PERCENT}(?!\\s+for\\s+(?!this\\b))`, page),
    ...matches(`established\\s+an?\\s+(?:minimum\\s+|total\\s+)?${MWBE}\\s+participation\\s+goal\\s+of\\s+${PERCENT}`, page),
    ...matches(`${PERCENT}\\s+Total\\s+${MWBE}\\s+Goal\\s+%`, page),
    ...matches(`Total\\s+${MWBE}\\s+Goal\\s+${PERCENT}`, page),
  ].filter((match) => {
    const before = text.slice(Math.max(0, match.index - 250), match.index);
    return Number(match[1]) >= 1 && Number(match[1]) <= 100
      && !/\b(?:example|sample|illustrat\w*|hypothetical\w*)\b/i.test(before + match[0])
      && !isConditional(text, match.index)
      && !isInQuestion(text, match.index);
  }).map((match) => hit(page, match, { applicability: "required", value: `${Number(match[1])}%` }));
}

function contractTermSentences(page) {
  const label = "Anticipated\\s+(?:Initial\\s+)?(?:Contract\\s+Term|(?:Period\\s*\\/\\s*)?Term\\s+of\\s+(?:the\\s+)?Contract)(?:\\s+is)?\\s*:\\s*";
  const lengths = matches(`${label}(\\d{1,4}|\\d,\\d{3})\\s+(Consecutive\\s+Calendar\\s+Days|Calendar\\s+Days|Years?|Months?)\\b`, page)
    .map((match) => hit(page, match, { applicability: "informational", value: `${match[1]} ${match[2]}` }));
  const scheduleLengths = matches(`Schedule\\s+A\\s*[–—-]\\s*(\\d{1,3}(?:,\\d{3})+|\\d{1,4})\\s+(consecutive\\s+calendar\\s+days)\\b`, page)
    .filter((match) => !isConditional(page.normalized_text, match.index) && !isInQuestion(page.normalized_text, match.index))
    .map((match) => hit(page, match, { applicability: "informational", value: `${match[1]} ${match[2]}` }));
  const ranges = matches(`${label}(?:From:\\s*)?(${MONTH_DATE})\\s*(?:-|–|—|to:?|through)\\s*(${MONTH_DATE})`, page)
    .filter((match) => Date.parse(match[2]) > Date.parse(match[1]))
    .map((match) => hit(page, match, { applicability: "informational", value: `${match[1]} to ${match[2]}` }));
  return [...lengths, ...scheduleLengths, ...ranges];
}

function countOf(word, digits) {
  const spelled = word ? NUMBER_WORDS[word.toLowerCase()] : null;
  if (spelled && digits && spelled !== Number(digits)) return null;
  return spelled || Number(digits) || null;
}

const TRADE_CONTEXT = /\b(?:installers?|fabricators?|welders?|applicators?|erectors?|sub-?\s?contractors?\s+shall|quality\s+assurance|this\s+section|work\s+specified|acceptable\s+contractor)\b|\bsection\s+\d{2}\s?\d{2}\s?\d{2}\b/i;
const FIRM_CONTEXT = /\bbid\s+(?:submission|opening)\b|\bnon-?responsive\b|\bbusiness\s+experience\b|\bcomparable\s+magnitude\b/i;

function experienceSentences(page) {
  const text = page.normalized_text;
  return matches(`(?:The\\s+)?\\b(bidders?|proposers?|contractor)\\s+(?:shall|must)\\s+have\\s+(?:a\\s+minimum\\s+of|at\\s+least|no\\s+less\\s+than|not\\s+less\\s+than)\\s+${NUMBER}\\s+(?:consecutive\\s+)?years?['’]?\\s+(?:of\\s+)?(?:[a-z-]+\\s+){0,3}?experience\\b[^.]{0,220}\\.?`, page)
    .flatMap((match) => {
      const count = countOf(match[2], match[3]);
      const startsSentence = /(?:^|[.,;:•)])\s*$/.test(text.slice(0, match.index));
      if (!count || !startsSentence || isInQuestion(text, match.index)) return [];
      if (/^contractor$/i.test(match[1])) {
        // Specifications also call a trade "the Contractor", so the page must be about the bidding firm.
        if (TRADE_CONTEXT.test(text) || !FIRM_CONTEXT.test(text)) return [];
      } else if (TRADE_CONTEXT.test(text.slice(Math.max(0, match.index - 300), match.index) + match[0])) return [];
      return [hit(page, match, { applicability: "required", value: `At least ${count} year${count === 1 ? "" : "s"} of experience required` })];
    });
}

const BOND_FORM = { heading: `${BONDS}\\s*:?`, options: REQUIRED_OPTIONS, readingOf: bondFormReading };
const BOND_RULE = {
  role: "bond_insurance",
  form: BOND_FORM,
  sentences: bondSentences,
  basis: "verbatim performance and payment bond statement",
};

const REQUIREMENT_RULES = Object.freeze([
  { id: "performance-bond", subject: "Performance bond", ...BOND_RULE },
  { id: "payment-bond", subject: "Payment bond", ...BOND_RULE },
  {
    id: "bid-bond",
    subject: "Bid bond / bid security",
    role: "bond_insurance",
    form: { heading: "Bid\\s+Security\\s*:?", options: REQUIRED_OPTIONS, readingOf: requiredReading },
    sentences: bidSecuritySentences,
    basis: "verbatim bid security statement",
  },
  {
    id: "pre-bid-conference-attendance",
    subject: "Pre-bid conference attendance",
    role: "solicitation_instructions",
    form: {
      heading: "Pre-?\\s?(?:Bid|Proposal)\\s+Conference\\s*:?",
      options: CONFERENCE_OPTIONS,
      readingOf: (option) => CONFERENCE_READINGS[option],
    },
  },
  {
    id: "mwbe-participation-goal",
    subject: "Project M/WBE participation goal",
    role: "participation_plan",
    sentences: mwbeGoalSentences,
    basis: "verbatim M/WBE participation goal clause",
  },
  {
    id: "period-of-performance",
    subject: "Period of performance (term of contract)",
    role: "scope_specification",
    sentences: contractTermSentences,
    basis: "labelled anticipated contract term",
  },
  {
    id: "experience-requirement",
    subject: "Minimum bidder experience",
    role: "eligibility_evidence",
    sentences: experienceSentences,
    basis: "verbatim bidder minimum experience clause",
  },
]);

/** The one reading every statement supports, preferring the text layer and a stated amount. */
function agreedHit(hits) {
  const typed = hits.filter(({ page }) => !isOcrPage(page));
  const pool = typed.length ? typed : hits;
  if (new Set(pool.map((item) => item.applicability)).size !== 1 || pool[0].value == null) return null;
  const specific = pool.filter((item) => item.value !== "Required");
  const candidates = specific.length ? specific : pool;
  return new Set(candidates.map((item) => item.value.toLowerCase())).size === 1 ? candidates[0] : null;
}

/** Statements for every rule whose id no earlier rule has already answered. */
export function readRequirementStatements(orderedPages, answeredIds = new Set()) {
  const statements = [];
  for (const rule of REQUIREMENT_RULES) {
    if (answeredIds.has(rule.id)) continue;
    const form = rule.form
      ? formReadings(orderedPages, rule.form.heading, rule.form.options, rule.form.readingOf)
      : { hits: [], undecided: false };
    if (form.undecided) continue;
    const fromForm = form.hits.length > 0;
    const found = agreedHit(fromForm ? form.hits : orderedPages.flatMap((page) => rule.sentences?.(page) ?? []));
    if (!found) continue;
    statements.push({
      id: rule.id,
      role: rule.role,
      subject: rule.subject,
      applicability: found.applicability,
      value: found.value,
      basis: fromForm ? "marked option on the agency form" : rule.basis,
      pdf_page: found.page.page_number,
      excerpt: found.page.normalized_text.slice(found.start, found.end).trim(),
    });
  }
  return statements;
}
