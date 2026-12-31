// Suggested questions page (/leads/questions/): eighteen starting questions
// tied to live counts in site/data/leads.json, each with what has already
// been read together and the steps left for a reader, plus the earlier checked
// questions and checked-and-set-aside null results folded in from /investigate/.
//
// The same renderer also builds /leads/questions/all/: the full text of every
// question on one page, each open and anchored by its id, for print, for
// find-in-page and for readers without scripts. That address is canonical to
// itself and is linked from the question page only.
//
// Every lead count and denominator shown on this page is read from
// site/data/leads.json by lead slug through projectLeadDetail. Naming an
// unknown lead slug throws loudly so the build fails instead of drifting.

import { projectLeadDetail } from "../capabilities/leads.mjs";
import { escapeAiDiscoveryHtml as esc } from "./ai_discovery.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";
import { formatHumanDate } from "./human_date.mjs";
import { crossingHref, LEADS_PAGE_DATA_PATH, LEADS_PAGE_PATH } from "./leads_page.mjs";

export const LEAD_QUESTIONS_PATH = "/leads/questions/";
export const LEAD_QUESTIONS_URL = "https://cityscroll.org/leads/questions/";
export const LEAD_QUESTIONS_ALL_PATH = "/leads/questions/all/";
export const LEAD_QUESTIONS_ALL_URL = "https://cityscroll.org/leads/questions/all/";
export const LEAD_QUESTIONS_ALL_LABEL = "All on one page";
export const LEAD_QUESTIONS_DATA_PATH = "/data/lead_questions.json";
export const INVESTIGATE_QUESTIONS_DATA_PATH = "/data/investigate_questions.json";
export const LEAD_QUESTIONS_SCHEMA = "cityscroll.lead_questions.v1";
export const INVESTIGATE_SCHEMA = "cityscroll.investigate_questions.v1";
export const INVESTIGATE_PATH = "/investigate/";

const TITLE = "Suggested questions";
const DESCRIPTION = "Eighteen questions you can check against New York City public records, paired with live lead counts, record crossings, what has already been read together, what is left for a reader, and questions already checked and set aside.";
const CONTACT_URL = "https://cityscroll.org/about.html#contact";
const PROSE = Object.freeze(["read", "found", "usual_explanation", "does_not_show"]);
const VALID_STATES = Object.freeze(["ready", "one join away"]);
const MAX_STEPS = 3;
const FIGURE_MARK = "\u0000";
const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });
const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-body)}
.questions-doc{max-width:920px;margin:auto;padding:0 28px 72px}
.questions-doc h1,.questions-doc h2,.questions-doc h3{font-family:var(--font-display);letter-spacing:-.01em;line-height:1.18;margin:0;overflow-wrap:anywhere}
.questions-doc p{margin:0}
.questions-doc a{color:var(--color-action);text-underline-offset:3px}
.questions-doc a:hover{color:var(--color-action-hover)}
.questions-crumb{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:24px;font:500 .875rem/1.4 var(--ui);color:var(--muted)}
.questions-crumb a{color:var(--ink-soft);text-decoration:none}
.questions-crumb a:hover{color:var(--color-action);text-decoration:underline}
.questions-crumb-sep{color:var(--muted)}
.questions-header{padding:16px 0 8px}
.questions-header h1{font-size:clamp(1.9rem,4.5vw,2.8rem);letter-spacing:-.02em;line-height:1.1}
.questions-lede{margin-top:12px!important;max-width:68ch;font-size:1.05rem;line-height:1.55;color:var(--ink-soft)}
.questions-note{margin-top:20px;padding:16px 20px;background:var(--card);border:1px solid var(--rule);border-radius:12px}
.questions-note h2{font-size:1.1rem}
.questions-note p{margin-top:8px;max-width:70ch;color:var(--ink-soft);font-size:.96rem}
.questions-section{margin-top:36px}
.questions-section > h2{font-size:1.45rem}
.questions-section-lede{margin-top:8px!important;max-width:68ch;color:var(--ink-soft);font-size:.96rem}
.questions-grid{list-style:none;margin:18px 0 0;padding:0;display:grid;gap:16px}
.question-card{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:20px 22px}
.question-card-one-join{border-style:dashed}
.question-meta{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px;font:500 .82rem/1.3 var(--ui)}
.question-state{display:inline-block;padding:3px 9px;border-radius:999px;font-weight:600;border:1px solid var(--rule-strong)}
.question-state-ready{color:var(--color-brand);background:var(--cs-action-tint);border-color:var(--cs-action-tint-border)}
.question-state-one-join{color:#7c5200;background:#fdf6e3;border-color:#e4c87a}
.question-crossing{display:inline-flex;align-items:center;gap:5px;color:var(--ink-soft);text-decoration:none;padding:2px 8px;border-radius:6px;background:var(--paper-2)}
.question-crossing:hover{color:var(--color-action);text-decoration:underline}
.question-card h3{font-size:1.18rem}
.question-gap{margin-top:12px;padding:11px 14px;border-left:3px solid #b8841f;background:var(--paper);border-radius:0 8px 8px 0;font-size:.94rem;color:var(--ink-soft)}
.question-gap b{color:var(--ink)}
.question-leads{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:8px}
.question-leads li{padding:11px 14px;background:var(--paper);border:1px solid var(--rule);border-radius:8px;font-size:.94rem}
.question-lead-title{display:block;font-weight:600}
.question-lead-figure{display:block;margin-top:3px;color:var(--ink-soft);font-size:.9rem}
.question-lead-figure b{color:var(--ink);font-weight:600}
.question-steps-label{margin-top:14px!important;font:600 .88rem/1.4 var(--ui);color:var(--ink-soft)}
.question-read{margin:6px 0 0;padding-left:20px;color:var(--ink);font-size:.94rem}
.question-read li{margin-top:5px}
.question-read li:first-child{margin-top:0}
.question-read b{font-weight:600}
.question-steps{margin:6px 0 0;padding-left:20px;color:var(--ink-soft);font-size:.94rem}
.question-steps li{margin-top:5px}
.question-steps li:first-child{margin-top:0}
.investigate-list{margin:16px 0 0;padding:0;list-style:none}
.investigate-list > li{padding:20px 0;border-top:1px solid var(--rule)}
.investigate-entry h3{font-size:1.14rem;margin-bottom:10px}
.investigate-entry dl{display:grid;gap:9px;margin:0}
.investigate-entry dl > div{display:grid;grid-template-columns:11rem minmax(0,1fr);gap:2px 20px;align-items:baseline}
.investigate-entry dt{color:var(--ink-soft);font-weight:600;font-size:.93rem}
.investigate-entry dd{margin:0;color:var(--ink);font-size:.95rem}
.investigate-read-on{color:var(--muted)}
.questions-doc .node-footer{margin-top:48px}
@media(max-width:720px){
.questions-doc{padding:0 18px 56px}
.question-card{padding:16px 18px}
.investigate-entry dl > div{grid-template-columns:minmax(0,1fr)}
}
`;

const number = (value) => FORMAT_NUMBER.format(value);
const day = (civilDay) => `<time datetime="${esc(civilDay)}">${esc(FORMAT_DAY.format(new Date(`${civilDay}T00:00:00Z`)))}</time>`;

export function formatFigure({ value, unit } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Figure is not a number: ${value}`);
  if (unit === "usd") {
    const digits = Number.isInteger(value) ? 0 : 2;
    return `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }
  return `${value.toLocaleString("en-US")}${unit === "percent" ? "%" : ""}`;
}

function shownDate(iso) {
  const shown = formatHumanDate(iso);
  if (!shown) throw new Error(`Date cannot be read: ${iso}`);
  return shown;
}

function isFourDigitYear(value) {
  if (typeof value !== "string" || value.length !== 4) return false;
  for (let index = 0; index < 4; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function fill(template, figures, used, where) {
  const source = String(template);
  let result = "";
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf("{", cursor);
    if (open === -1) {
      result += source.slice(cursor);
      break;
    }
    const close = source.indexOf("}", open + 1);
    if (close === -1) {
      result += source.slice(cursor);
      break;
    }
    result += source.slice(cursor, open);
    const token = source.slice(open + 1, close);
    const colon = token.indexOf(":");
    if (colon !== -1) {
      const kind = token.slice(0, colon);
      const argument = token.slice(colon + 1);
      if (kind === "date") {
        result += shownDate(argument);
      } else if (kind === "year" && isFourDigitYear(argument)) {
        result += argument;
      } else if (kind === "money") {
        result += formatFigure({ value: Number(argument), unit: "usd" });
      } else {
        throw new Error(`${where}: unknown token ${token}`);
      }
    } else {
      if (!Object.hasOwn(figures, token)) throw new Error(`${where}: no figure named ${token}`);
      used.push(token);
      result += formatFigure(figures[token]);
    }
    cursor = close + 1;
  }
  return result;
}

function entryView(entry, sources) {
  const figures = entry.figures || {};
  const used = [];
  const text = (template) => fill(template, figures, used, entry.id);
  const view = {
    id: entry.id,
    question: entry.question,
    sources: entry.sources.map(({ id, read_on }) => {
      if (!sources[id]) throw new Error(`${entry.id}: no source named ${id}`);
      return { ...sources[id], read_on: shownDate(read_on) };
    }),
    ...Object.fromEntries(PROSE.map((field) => [field, entry[field] ? text(entry[field]) : ""])),
    example: entry.example ? { ...entry.example, text: text(entry.example.text) } : null,
  };
  const usedSet = new Set(used);
  const unused = Object.keys(figures).filter((key) => !usedSet.has(key));
  if (unused.length) throw new Error(`${entry.id}: figures not shown on the page: ${unused.join(", ")}`);
  return view;
}

export function buildInvestigateView(data) {
  if (data?.schema !== INVESTIGATE_SCHEMA) throw new Error("Unknown questions file");
  const view = (entry) => entryView(entry, data.sources);
  return { questions: data.questions.map(view), set_aside: data.set_aside.map(view) };
}

function latestReadDay(whatWasRead) {
  let latest = "";
  for (const reading of whatWasRead || []) {
    if (typeof reading?.read_on === "string" && reading.read_on > latest) latest = reading.read_on;
  }
  return latest;
}

function projectLeadRef(id, slug, leadsDoc) {
  if (typeof slug !== "string" || !Object.hasOwn(leadsDoc.leads, slug)) {
    throw new Error(`${id}: unknown lead slug "${slug}"`);
  }
  const detail = projectLeadDetail(leadsDoc, slug);
  return {
    slug: detail.slug,
    title: detail.title,
    count: detail.count,
    out_of: detail.out_of,
    out_of_label: detail.out_of_label,
    read_on: latestReadDay(detail.what_was_read),
  };
}

/**
 * One thing CityScroll has already read together for a question. The sentence
 * carries no typed number: every figure is a {placeholder} naming a figure of
 * the lead it cites, so the card cannot drift from site/data/leads.json.
 */
function projectReadAlready(id, index, item, leadSlugs, leadsDoc) {
  const where = `${id}: read_already[${index}]`;
  const slug = String(item?.lead || "");
  if (!leadSlugs.includes(slug)) throw new Error(`${where} cites a lead the question does not list: "${slug}"`);
  const template = String(item?.text || "").trim();
  if (!template) throw new Error(`${where} has no text`);
  const figures = leadsDoc.leads[slug].figures || {};
  let bare = "";
  let text = "";
  const used = [];
  let cursor = 0;
  while (cursor < template.length) {
    const open = template.indexOf("{", cursor);
    const close = open === -1 ? -1 : template.indexOf("}", open + 1);
    if (open === -1 || close === -1) {
      bare += template.slice(cursor);
      text += template.slice(cursor);
      break;
    }
    const name = template.slice(open + 1, close);
    if (!Object.hasOwn(figures, name)) throw new Error(`${where}: lead ${slug} has no figure named ${name}`);
    bare += template.slice(cursor, open);
    text += template.slice(cursor, open) + FIGURE_MARK + used.length + FIGURE_MARK;
    used.push({ name, value: figures[name].value, shown: formatFigure(figures[name]) });
    cursor = close + 1;
  }
  for (let position = 0; position < bare.length; position += 1) {
    const code = bare.charCodeAt(position);
    if (code >= 48 && code <= 57) throw new Error(`${where}: a number must be a {figure} of lead ${slug}, not typed`);
  }
  return { lead: slug, template, text, figures: used };
}

function projectSuggestedQuestion(entry, knownKinds, leadsDoc) {
  const id = String(entry?.id || "").trim();
  if (!id) throw new Error("Invalid question id");
  const question = String(entry?.question || "").trim();
  if (!question || !question.endsWith("?")) throw new Error(`${id}: question must be a sentence ending with ?`);
  const recordKinds = Array.isArray(entry?.record_kinds) ? entry.record_kinds : [];
  if (recordKinds.length !== 2) throw new Error(`${id}: record_kinds must name two record kinds`);
  if (knownKinds.size && (!knownKinds.has(recordKinds[0]) || !knownKinds.has(recordKinds[1]))) {
    throw new Error(`${id}: unknown record kind`);
  }
  const state = String(entry?.state || "");
  if (!VALID_STATES.includes(state)) throw new Error(`${id}: invalid state ${state}`);
  const notYet = entry?.not_yet_read_together ? String(entry.not_yet_read_together).trim() : "";
  if (state === "one join away" && !notYet) {
    throw new Error(`${id}: 'one join away' question must explain what is not yet read together`);
  }
  const steps = Array.isArray(entry?.steps) ? entry.steps.map((step) => String(step || "").trim()).filter(Boolean) : [];
  if (steps.length < 1 || steps.length > MAX_STEPS) throw new Error(`${id}: must include one to ${MAX_STEPS} steps left for a reader`);
  const leadSlugs = Array.isArray(entry?.leads) ? entry.leads : [];
  if (state === "ready" && leadSlugs.length === 0) {
    throw new Error(`${id}: ready question must reference at least one lead slug`);
  }
  const leads = leadSlugs.map((slug) => projectLeadRef(id, slug, leadsDoc));
  const readAlready = (Array.isArray(entry?.read_already) ? entry.read_already : [])
    .map((item, index) => projectReadAlready(id, index, item, leadSlugs, leadsDoc));
  if (state === "one join away" && readAlready.length) {
    throw new Error(`${id}: a question that is one join away cannot list what was already read together`);
  }
  return {
    id,
    question,
    record_kinds: recordKinds,
    state,
    not_yet_read_together: notYet,
    read_already: readAlready,
    steps,
    leads,
  };
}

/** Validate site/data/lead_questions.json against site/data/leads.json and project live figures. */
export function buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc = null) {
  if (questionsDoc?.schema !== LEAD_QUESTIONS_SCHEMA || !Array.isArray(questionsDoc.questions)) {
    throw new Error("Unknown lead_questions file");
  }
  if (leadsDoc?.schema !== "cityscroll.leads.v1" || typeof leadsDoc.leads !== "object") {
    throw new Error("Unknown leads file");
  }
  const knownKinds = new Set(Array.isArray(leadsDoc.record_kinds) ? leadsDoc.record_kinds : []);
  const questions = questionsDoc.questions.map((entry) => projectSuggestedQuestion(entry, knownKinds, leadsDoc));
  if (new Set(questions.map((item) => item.id)).size !== questions.length) {
    throw new Error("Duplicate question id in lead_questions.json");
  }
  const folded = investigateDoc ? buildInvestigateView(investigateDoc) : { questions: [], set_aside: [] };
  return { questions, folded };
}

/** Return the suggested questions that reference a given lead slug. */
export function questionsForLead(questionsDoc, slug) {
  if (!questionsDoc || !Array.isArray(questionsDoc.questions) || !slug) return [];
  const matches = [];
  for (const entry of questionsDoc.questions) {
    if (Array.isArray(entry?.leads) && entry.leads.includes(slug)) {
      matches.push({
        id: entry.id,
        question: entry.question,
        state: entry.state,
        href: `${LEAD_QUESTIONS_PATH}#${entry.id}`,
      });
    }
  }
  return matches;
}

function renderReadAlready(item) {
  const pieces = item.text.split(FIGURE_MARK);
  let html = "";
  for (let index = 0; index < pieces.length; index += 1) {
    if (index % 2 === 0) {
      html += esc(pieces[index]);
    } else {
      const figure = item.figures[Number(pieces[index])];
      html += `<b data-read-figure="${esc(figure.name)}" data-read-value="${esc(figure.value)}">${esc(figure.shown)}</b>`;
    }
  }
  return `<li data-read-lead="${esc(item.lead)}">${html}</li>`;
}

function renderQuestionCard(entry) {
  const isReady = entry.state === "ready";
  const stateLabel = isReady ? "Ready" : "One join away";
  const stateClass = isReady ? "question-state-ready" : "question-state-one-join";
  const crossingText = `${entry.record_kinds[0]} × ${entry.record_kinds[1]}`;
  const leadsHtml = entry.leads.length
    ? `<ul class="question-leads" data-question-leads>
${entry.leads.map((lead) => `<li data-lead-ref="${esc(lead.slug)}"><a class="question-lead-title" href="/leads/${esc(lead.slug)}">${esc(lead.title)}</a><span class="question-lead-figure"><b data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</b> out of <b data-lead-out-of="${esc(lead.out_of)}">${esc(number(lead.out_of))}</b> ${esc(lead.out_of_label)}${lead.read_on ? ` · read ${day(lead.read_on)}` : ""}</span></li>`).join("\n")}
</ul>`
    : "";
  const gapHtml = entry.not_yet_read_together
    ? `<p class="question-gap" data-question-gap><b>Not yet read together:</b> ${esc(entry.not_yet_read_together)}</p>`
    : "";
  const readHtml = entry.read_already.length
    ? `<p class="question-steps-label">Already read together</p>
<ul class="question-read" data-question-read>
${entry.read_already.map(renderReadAlready).join("\n")}
</ul>`
    : "";
  return `<li><article class="question-card${isReady ? "" : " question-card-one-join"}" id="${esc(entry.id)}" data-suggested-question="${esc(entry.id)}" data-question-state="${esc(entry.state)}">
<div class="question-meta">
<span class="question-state ${stateClass}">${stateLabel}</span>
<a class="question-crossing" href="${esc(crossingHref(entry.record_kinds))}#leads">${esc(crossingText)}</a>
</div>
<h3>${esc(entry.question)}</h3>
${gapHtml}
${leadsHtml}
${readHtml}
<p class="question-steps-label">${entry.read_already.length ? "Left for a reader" : "First steps"}</p>
<ol class="question-steps">
${entry.steps.map((step) => `<li>${esc(step)}</li>`).join("\n")}
</ol>
</article></li>`;
}

const row = (term, body) => `<div><dt>${term}</dt><dd>${body}</dd></div>`;
const sourceLinks = (entry) => entry.sources
  .map((source) => `<a href="${esc(source.url)}">${esc(source.name)}</a><span class="investigate-read-on"> read ${esc(source.read_on)}</span>`)
  .join("<br>");

function renderExample({ contract_id: id, agency, vendor, text }) {
  const href = `https://www.checkbooknyc.com/smart_search/citywide?search_term=${encodeURIComponent(id)}`;
  return `${esc(agency)}, ${esc(vendor)}: this contract ${esc(text)}<br><a href="${esc(href)}">Find ${esc(id)} on Checkbook NYC</a>`;
}

function renderFoldedEntry(entry, { aside = false } = {}) {
  const rows = [
    row("What was read", esc(entry.read)),
    row("What was found", esc(entry.found)),
    entry.usual_explanation ? row("Usual explanation", esc(entry.usual_explanation)) : "",
    row("What this does not show", esc(entry.does_not_show)),
    entry.example ? row("One example", renderExample(entry.example)) : "",
    row("Source", sourceLinks(entry)),
    aside ? "" : row("The records", "The list is not published yet."),
  ].filter(Boolean);
  return `<li><article class="investigate-entry" data-question="${esc(entry.id)}">
<h3 id="${esc(entry.id)}">${esc(entry.question)}</h3>
<dl>
${rows.join("\n")}
</dl>
</article></li>`;
}

const renderFoldedEntries = (entries, options) => `<ul class="investigate-list">
${entries.map((entry) => renderFoldedEntry(entry, options)).join("\n")}
</ul>`;

/**
 * Render the question page. `allOnOnePage` builds the second address,
 * /leads/questions/all/, from the same view: the content is the same, every
 * question is open, and the page names itself as canonical.
 */
export function renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc, inputSha256 = "", allOnOnePage = false }) {
  const pageTitle = allOnOnePage ? `${TITLE}, all on one page` : TITLE;
  const pageUrl = allOnOnePage ? LEAD_QUESTIONS_ALL_URL : LEAD_QUESTIONS_URL;
  const view = buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc);
  const readyCount = view.questions.filter((item) => item.state === "ready").length;
  const oneJoinCount = view.questions.filter((item) => item.state === "one join away").length;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle} · Leads · CityScroll</title>
<meta name="description" content="${esc(DESCRIPTION)}">
<link rel="canonical" href="${pageUrl}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${STYLE}</style>${inputSha256 ? `\n<meta name="input-sha256" content="${esc(inputSha256)}">` : ""}
<meta property="og:type" content="website"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${pageTitle} · Leads · CityScroll">
<meta property="og:description" content="${esc(DESCRIPTION)}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="https://cityscroll.org/assets/brand/cityscroll-social-card.png">
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="questions-doc">
<main id="main" tabindex="-1" data-lead-questions-page="1"${allOnOnePage ? ' data-lead-questions-all="1"' : ""}>
<nav class="questions-crumb" aria-label="Breadcrumb">
<a href="${LEADS_PAGE_PATH}">Leads</a><span class="questions-crumb-sep" aria-hidden="true">›</span>${allOnOnePage
    ? `<a href="${LEAD_QUESTIONS_PATH}">Suggested questions</a><span class="questions-crumb-sep" aria-hidden="true">›</span><span aria-current="page">${LEAD_QUESTIONS_ALL_LABEL}</span>`
    : '<span aria-current="page">Suggested questions</span>'}
</nav>
<header class="questions-header">
<h1>${TITLE}</h1>
<p class="questions-lede">Questions you can take further across New York City public records. Each question names the two record kinds it reads together, pulls current counts from the published lead file, says what has already been read together, and leaves the reader the steps that matching cannot do. ${oneJoinCount ? `${readyCount} are ready to open now and ${oneJoinCount} are one join away.` : `All ${readyCount} are ready to open now.`}</p>
</header>
<section class="questions-note" aria-labelledby="how-to-read">
<h2 id="how-to-read">How to read this page</h2>
<p>These are counts from public records. A count is a place to start asking, not a finding about any agency or vendor. Each figure comes from the published lead file on the day it was read, and official records may have changed since.</p>
<p>See something wrong? <a href="${CONTACT_URL}">Tell us how to fix it</a>${allOnOnePage ? "" : ` · <a href="${LEAD_QUESTIONS_ALL_PATH}" data-lead-questions-all-link>${LEAD_QUESTIONS_ALL_LABEL}</a>`}</p>
</section>
<section class="questions-section" aria-labelledby="suggested-questions-heading" data-suggested-questions>
<h2 id="suggested-questions-heading">Eighteen questions to take further</h2>
<p class="questions-section-lede">Each ready question links to the leads that answer it today.${oneJoinCount ? " Questions marked one join away name the records not yet read together." : ""} The steps left for a reader need a document, a visit or a source that is not held here.</p>
<ul class="questions-grid">
${view.questions.map(renderQuestionCard).join("\n")}
</ul>
</section>
<section class="questions-section" aria-labelledby="to-check">
<h2 id="to-check">Questions with something to check</h2>
<p class="questions-section-lede">Earlier record checks kept here with what was read, what was found, the usual explanation, and what the count does not show.</p>
${renderFoldedEntries(view.folded.questions)}
</section>
<section class="questions-section" aria-labelledby="set-aside">
<h2 id="set-aside">Checked and set aside</h2>
<p class="questions-section-lede">These questions were tested and the records did not support a pattern. They are listed so you know what has been checked.</p>
${renderFoldedEntries(view.folded.set_aside, { aside: true })}
</section>
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>
</body></html>
`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Serve /leads/questions/ and /leads/questions/all/ dynamically from the published data files. */
export async function handleLeadQuestionsPage(request, route, { read }) {
  const url = new URL(request.url);
  if (!route.slash) {
    url.pathname = route.all ? LEAD_QUESTIONS_ALL_PATH : LEAD_QUESTIONS_PATH;
    return Response.redirect(url.toString(), 301);
  }
  let html = null;
  try {
    const [questionsRes, leadsRes, investigateRes] = await Promise.all([
      read(LEAD_QUESTIONS_DATA_PATH),
      read(LEADS_PAGE_DATA_PATH),
      read(INVESTIGATE_QUESTIONS_DATA_PATH),
    ]);
    if (questionsRes?.ok && leadsRes?.ok && investigateRes?.ok) {
      const [questionsText, leadsText, investigateText] = await Promise.all([
        questionsRes.text(),
        leadsRes.text(),
        investigateRes.text(),
      ]);
      html = renderLeadQuestionsPage({
        questionsDoc: JSON.parse(questionsText),
        leadsDoc: JSON.parse(leadsText),
        investigateDoc: JSON.parse(investigateText),
        inputSha256: await sha256Hex(`${questionsText}\n${leadsText}\n${investigateText}`),
        allOnOnePage: Boolean(route.all),
      });
    }
  } catch {
    html = null;
  }
  if (html === null) {
    return new Response("This page could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
  });
}
