// Suggested questions page (/leads/questions/): eighteen starting questions
// tied to live counts in site/data/leads.json, each with what has already
// been read together and the steps left for a reader, plus the earlier checked
// questions and checked-and-set-aside null results folded in from /investigate/.
//
// /leads/questions/ is a short index: one row per question (the question, the
// record kinds it reads and one headline figure) that opens in place to one
// line per answering lead and the steps left for a reader. Each row holds a
// details element, so it opens without scripts. The question and its figure
// sit beside the summary control, which is named by the question and covers
// the whole closed row; the script only adds the record
// chips, "Open all" and the handling of ?records=<kind> and #<question id>.
//
// A question may be read against a third record, published as its own lead
// and named by the question's "third_record". It is one more row inside that
// question, never a card of its own: closed, the row shows one extra line;
// opened, the third record follows the answering leads. Such questions form
// the group "Three records read together" above "Two records read together".
// With no such question the page carries no group heading, style or script.
// At most three records are read together: the builder refuses a fourth.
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
export const MAX_SHORT_WORDS = 20;
export const RECORDS_PARAMETER = "records";
export const THREE_RECORDS_HEADING = "Three records read together";
export const TWO_RECORDS_HEADING = "Two records read together";
const THIRD_RECORD_FIELDS = Object.freeze(["record_kind", "lead", "short"]);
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

const INDEX_STYLE = `
.questions-index [hidden]{display:none!important}
.questions-index .questions-header{padding:12px 0 0}
.questions-index .questions-crumb{padding-top:14px}
.questions-index .questions-header h1{font-size:clamp(1.7rem,4.5vw,2.6rem)}
.questions-index .questions-lede{margin-top:6px!important;font-size:1rem}
.questions-care{margin-top:6px!important;max-width:70ch;font-size:.9rem;line-height:1.5;color:var(--ink-soft)}
.question-pick{margin-top:8px}
.question-pick-label{font:500 .82rem/1.4 var(--ui);color:var(--ink-soft)}
.question-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.question-chip{font:500 .875rem/1.2 var(--ui);min-height:44px;min-width:44px;padding:0 12px;border:1px solid var(--rule-strong);background:var(--card);border-radius:999px;color:var(--ink-soft);cursor:pointer}
.question-chip span{color:var(--muted);font-size:.78rem}
.question-chip[aria-pressed=true]{background:var(--cs-action-tint);border-color:var(--color-action);box-shadow:inset 0 0 0 1px var(--color-action);color:var(--color-brand);font-weight:600}
.question-status{margin-top:6px!important;font:500 .875rem/1.4 var(--ui);color:var(--ink-soft)}
.question-status:empty{margin:0!important}
.question-list-head{display:flex;justify-content:space-between;align-items:center;gap:8px;min-height:44px;margin-top:4px}
.question-list-head h2{font-size:1.05rem;color:var(--ink-soft)}
.question-link-button{font:500 .875rem/1.2 var(--ui);min-height:44px;min-width:44px;padding:0 4px;background:none;border:0;color:var(--color-action);text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.question-list{list-style:none;margin:4px 0 0;padding:0;background:var(--card);border:1px solid var(--rule);border-radius:12px;overflow:hidden}
.question-row,.question-fold{scroll-margin-top:12px}
.question-list > li + li{border-top:1px solid var(--rule)}
.question-list > li{position:relative;overflow:hidden}
.question-row-head{position:relative;min-height:44px;padding:11px 40px 11px 14px}
.question-row-head::after{content:"";position:absolute;right:16px;top:18px;width:9px;height:9px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg)}
.question-list > li:has(> details[open]) > .question-row-head::after{transform:rotate(225deg);top:22px}
.question-row-head h2,.question-row-head h3{font-size:1rem;line-height:1.35;font-weight:600}
.question-list summary{list-style:none;display:block;position:relative;height:44px;margin-top:-44px;cursor:pointer}
.question-list summary::-webkit-details-marker{display:none}
.question-list summary::before{content:"";position:absolute;left:0;right:0;bottom:0;height:4000px}
.question-list summary:focus-visible{outline:2px solid var(--color-action);outline-offset:-2px}
.question-list .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@supports selector(li:has(> a)){
.question-list summary:focus-visible{outline:0}
.question-list > li:has(summary:focus-visible) > .question-row-head{outline:2px solid var(--color-action);outline-offset:-2px}
}
.question-row-meta{display:block;margin-top:3px;font:500 .8rem/1.4 var(--ui);color:var(--ink-soft)}
.question-row-meta b{color:var(--ink);font-weight:600;white-space:nowrap}
.question-row-kinds{color:var(--color-brand)}
.question-row-body{padding:2px 14px 12px;border-top:1px dashed var(--rule)}
.question-row-body h4{margin:8px 0 4px;font:600 .82rem/1.4 var(--ui);color:var(--ink-soft)}
.question-row-body .question-gap{margin-top:10px}
.question-funnel{list-style:none;margin:0;padding:0}
.question-funnel li{display:grid;grid-template-columns:64px minmax(0,1fr);gap:10px;padding:6px 0;border-top:1px solid var(--paper-2)}
.question-funnel li:first-child{border-top:0}
.question-funnel-num{font:700 1.1rem/1.3 var(--font-display);text-align:right}
.question-funnel-what{font-size:.94rem;line-height:1.45;min-width:0}
.question-funnel-of{display:block;margin-top:2px;font-size:.82rem;color:var(--ink-soft)}
.question-left{margin:0;padding-left:20px;font-size:.94rem;line-height:1.45;color:var(--ink-soft)}
.question-left li{margin:2px 0}
.question-fold-body{padding:0 14px 6px;border-top:1px dashed var(--rule)}
.question-fold-body .questions-section-lede{margin-top:12px!important}
.question-fold-body .investigate-list > li:first-child{border-top:0}
.questions-index .questions-section{margin-top:24px}
@media(max-width:399px){
.question-funnel li{grid-template-columns:minmax(0,1fr);gap:0}
.question-funnel-num{display:none}
}
@media(min-width:700px){
.question-row-head{padding:13px 44px 13px 18px}
.question-row-body{padding:2px 18px 16px}
.question-fold-body{padding:0 18px 8px}
.question-row-head h2,.question-row-head h3{font-size:1.06rem}
}
@media print{
.question-pick,.question-status,.question-link-button{display:none!important}
.question-row-head::after{display:none}
.question-list details:not([open])::details-content{display:block;content-visibility:visible}
}
`;

// Added only when a question is read against a third record.
const GROUP_STYLE = `
.question-row-third{display:block;margin-top:5px;padding-left:9px;border-left:3px solid var(--color-action);font-size:.875rem;line-height:1.4;color:var(--ink-soft)}
.question-row-third b{color:var(--color-brand);font-weight:600}
.question-third-tag{font:600 .75rem/1.4 var(--ui);border:1px solid var(--color-action);background:var(--card);border-radius:6px;padding:1px 6px;color:var(--color-brand)}
.question-funnel li.question-funnel-third{border-left:3px solid var(--color-action);margin-left:-14px;padding-left:11px}
.question-third-why{display:block;margin-top:3px;font-size:.82rem;color:var(--ink-soft)}
.question-group-count{font-weight:500;color:var(--muted)}
.question-list-head .question-link-button{margin-left:auto}
.question-leads li.question-lead-third{border-left:3px solid var(--color-action)}
.question-lead-third .question-third-tag{display:inline-block;margin-bottom:4px}
@media(min-width:700px){
.question-funnel li.question-funnel-third{margin-left:-18px;padding-left:15px}
}
`;

// Hides a group and its heading when the chosen record kind leaves it empty.
const GROUP_SCRIPT = `[].forEach.call(doc.querySelectorAll("[data-question-group]"),function(list){var any=[].some.call(list.children,function(item){return !item.hidden}),name=doc.querySelector('[data-question-group-head="'+list.getAttribute("data-question-group")+'"]');list.hidden=!any;if(name)name.hidden=!any});`;

// Adds the record chips and "Open all", keeps the chosen record kind in the
// address as ?records=<kind>, and makes a link to #<question id> open that
// question whatever filter the address carries. Without it every row is
// listed and still opens.
const indexScript = (grouped) => `(function(){
var doc=document,pick=doc.getElementById("question-pick"),status=doc.getElementById("question-status"),head=doc.querySelector("[data-question-list-head]");
var rows=[].slice.call(doc.querySelectorAll("[data-question-row]"));
if(!pick||!status||!head||!rows.length)return;
var kindsOf=function(row){return row.getAttribute("data-kinds").split("|")};
var box=pick.querySelector("[data-question-chips]"),chips=[];
pick.getAttribute("data-record-kinds").split("|").forEach(function(kind){
var count=rows.filter(function(row){return kindsOf(row).indexOf(kind)!==-1}).length;
if(!count)return;
var chip=doc.createElement("button"),figure=doc.createElement("span");
chip.type="button";chip.className="question-chip";chip.setAttribute("aria-pressed","false");chip.setAttribute("data-kind",kind);
figure.textContent=String(count);chip.appendChild(doc.createTextNode(kind+" "));chip.appendChild(figure);
box.appendChild(chip);chips.push(chip);
});
var all=doc.createElement("button");
all.type="button";all.className="question-link-button";all.id="question-open-all";all.textContent="Open all";
head.appendChild(all);pick.hidden=false;
var pressed=function(){for(var i=0;i<chips.length;i+=1){if(chips[i].getAttribute("aria-pressed")==="true")return chips[i]}return null};
var press=function(chip){chips.forEach(function(other){other.setAttribute("aria-pressed",other===chip?"true":"false")})};
var label=function(){
var shown=rows.filter(function(row){return !row.hidden});
all.textContent=shown.length&&shown.every(function(row){return row.querySelector("details").open})?"Close all":"Open all";
};
var apply=function(write){
var on=pressed(),kind=on?on.getAttribute("data-kind"):"",shown=0;
rows.forEach(function(row){var keep=!kind||kindsOf(row).indexOf(kind)!==-1;row.hidden=!keep;if(keep)shown+=1});${grouped ? GROUP_SCRIPT : ""}
status.textContent=kind?shown+(shown===1?" question reads ":" questions read ")+kind:"";
label();
if(write)history.replaceState(null,"",location.pathname+(kind?"?${RECORDS_PARAMETER}="+encodeURIComponent(kind):"")+location.hash);
};
chips.forEach(function(chip){chip.addEventListener("click",function(){press(chip.getAttribute("aria-pressed")==="true"?null:chip);apply(true)})});
all.addEventListener("click",function(){
var open=all.textContent==="Open all";
rows.forEach(function(row){if(!row.hidden)row.querySelector("details").open=open});
label();
});
rows.forEach(function(row){row.querySelector("details").addEventListener("toggle",label)});
addEventListener("beforeprint",function(){[].forEach.call(doc.querySelectorAll("#main details"),function(item){item.open=true})});
var target=function(){
var id=location.hash?decodeURIComponent(location.hash.slice(1)):"";
var found=id?doc.getElementById(id):null;
return found&&doc.getElementById("main").contains(found)?found:null;
};
var want=new URLSearchParams(location.search).get("${RECORDS_PARAMETER}"),first=target();
var firstRow=first&&first.hasAttribute("data-question-row")?first:null;
if(want&&!(firstRow&&kindsOf(firstRow).indexOf(want)===-1)){
chips.forEach(function(chip){if(chip.getAttribute("data-kind")===want)press(chip)});
}
apply(false);
var openTarget=function(){
var found=target();
if(!found)return;
if(found.hasAttribute("data-question-row")){
if(found.hidden){press(null);apply(true)}
}
var holder=found.closest(".question-row,.question-fold");
if(holder)holder.querySelector("details").open=true;
for(var node=found.parentNode;node&&node.id!=="main";node=node.parentNode){if(node.tagName==="DETAILS")node.open=true}
found.scrollIntoView({block:"start"});
};
addEventListener("hashchange",openTarget);
openTarget();
})();`;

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
    count_unit: String(leadsDoc.leads[slug].figures?.count?.unit || ""),
    out_of_unit: String(leadsDoc.leads[slug].figures?.out_of?.unit || ""),
    read_on: latestReadDay(detail.what_was_read),
  };
}

/**
 * Fill one sentence about a lead. The sentence carries no typed number: every
 * figure is a {placeholder} naming a figure of the lead it cites, so the page
 * cannot drift from site/data/leads.json.
 */
function fillLeadSentence(where, template, slug, figures) {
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
  return { bare, text, figures: used };
}

const wordCount = (sentence) => sentence.split(" ").filter(Boolean).length;

/** A short sentence about a lead: every placeholder filled, at most MAX_SHORT_WORDS words. */
function projectShort(where, value, slug, figures) {
  const shortTemplate = String(value || "").trim();
  if (!shortTemplate) throw new Error(`${where} has no short sentence`);
  const short = fillLeadSentence(`${where} short`, shortTemplate, slug, figures);
  if (short.bare.includes("{") || short.bare.includes("}")) throw new Error(`${where} short: a placeholder is not filled`);
  const plain = short.text.split(FIGURE_MARK).map((piece, position) => (position % 2 ? short.figures[Number(piece)].shown : piece)).join("");
  const words = wordCount(plain);
  if (words > MAX_SHORT_WORDS) throw new Error(`${where} short: ${words} words, at most ${MAX_SHORT_WORDS} allowed`);
  return { template: shortTemplate, text: short.text, figures: short.figures };
}

/**
 * One thing CityScroll has already read together for a question: the long
 * `text` shown on the all-on-one-page address and the `short` sentence the
 * index shows, at most MAX_SHORT_WORDS words once its figures are filled in.
 */
function projectReadAlready(id, index, item, leadSlugs, leadsDoc) {
  const where = `${id}: read_already[${index}]`;
  const slug = String(item?.lead || "");
  if (!leadSlugs.includes(slug)) throw new Error(`${where} cites a lead the question does not list: "${slug}"`);
  const template = String(item?.text || "").trim();
  if (!template) throw new Error(`${where} has no text`);
  const figures = leadsDoc.leads[slug].figures || {};
  const long = fillLeadSentence(where, template, slug, figures);
  return { lead: slug, template, text: long.text, figures: long.figures, short: projectShort(where, item?.short, slug, figures) };
}

/**
 * A third record a question is read against: its record kind, the published
 * lead that carries the reading and one short sentence filled from that lead.
 * A lead missing from the lead file fails the build, and so does anything that
 * would put a fourth record on the page.
 */
function projectThirdRecord(entry, id, knownKinds, leadSlugs, leadsDoc) {
  if (entry?.fourth_record !== undefined || (Array.isArray(entry?.third_record) && entry.third_record.length > 1)) {
    throw new Error(`${id}: at most three records are read together; a fourth is refused`);
  }
  const third = entry?.third_record;
  if (third === undefined) return null;
  const where = `${id}: third_record`;
  if (third === null || typeof third !== "object" || Array.isArray(third)) throw new Error(`${where} must be one object`);
  const unknown = Object.keys(third).filter((key) => !THIRD_RECORD_FIELDS.includes(key));
  if (unknown.length) throw new Error(`${where} has an unknown field: ${unknown.join(", ")}`);
  const kind = String(third.record_kind || "");
  if (!knownKinds.has(kind)) throw new Error(`${where}: unknown record kind "${kind}"`);
  const slug = String(third.lead || "");
  if (!Object.hasOwn(leadsDoc.leads, slug)) throw new Error(`${where}: lead "${slug}" is not in the published lead file`);
  if (leadSlugs.includes(slug)) throw new Error(`${where}: lead "${slug}" already answers the question`);
  const lead = projectLeadRef(id, slug, leadsDoc);
  const short = projectShort(where, third.short, slug, leadsDoc.leads[slug].figures || {});
  if (!short.figures.some((figure) => figure.name === "count")) throw new Error(`${where} short: the sentence must state the lead's {count}`);
  const [explanation] = projectLeadDetail(leadsDoc, slug).ordinary_explanations || [];
  if (!explanation) throw new Error(`${where}: lead "${slug}" gives no usual explanation`);
  return { record_kind: kind, lead, short, usual_explanation: explanation };
}

/**
 * The one figure a closed row shows: the first answering lead's count, what it
 * is out of, and the unit from the lead file. A question sets "headline":
 * false when that count does not answer the question as worded, and a count
 * that equals what it is out of is never shown as a headline.
 */
function projectHeadline(entry, id, leads) {
  if (entry?.headline === false) return null;
  if (entry?.headline !== undefined) throw new Error(`${id}: headline may only be set to false`);
  const [first] = leads;
  if (!first || !Number.isFinite(first.count) || !Number.isFinite(first.out_of) || first.count === first.out_of) return null;
  const unit = first.out_of_unit || first.count_unit;
  if (!unit) throw new Error(`${id}: lead ${first.slug} states no unit for its headline`);
  return { lead: first.slug, count: first.count, out_of: first.out_of, unit };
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
    headline: projectHeadline(entry, id, leads),
    third_record: projectThirdRecord(entry, id, knownKinds, leadSlugs, leadsDoc),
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
    if ((Array.isArray(entry?.leads) && entry.leads.includes(slug)) || entry?.third_record?.lead === slug) {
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

const leadFigureLine = (lead) => `<span class="question-lead-figure"><b data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</b> out of <b data-lead-out-of="${esc(lead.out_of)}">${esc(number(lead.out_of))}</b> ${esc(lead.out_of_label)}${lead.read_on ? ` · read ${day(lead.read_on)}` : ""}</span>`;

function renderQuestionCard(entry) {
  const isReady = entry.state === "ready";
  const stateLabel = isReady ? "Ready" : "One join away";
  const stateClass = isReady ? "question-state-ready" : "question-state-one-join";
  const crossingText = `${entry.record_kinds[0]} × ${entry.record_kinds[1]}`;
  const third = entry.third_record;
  const thirdHtml = third
    ? `\n<li data-lead-ref="${esc(third.lead.slug)}" data-third-record="${esc(third.record_kind)}" class="question-lead-third"><span class="question-third-tag">Third record: ${esc(third.record_kind)}</span><a class="question-lead-title" href="/leads/${esc(third.lead.slug)}" data-read-lead="${esc(third.lead.slug)}">${renderFilled(third.short)}</a>${leadFigureLine(third.lead)}<span class="question-third-why">Usual explanation: ${esc(third.usual_explanation)}</span></li>`
    : "";
  const leadsHtml = entry.leads.length || third
    ? `<ul class="question-leads" data-question-leads>
${entry.leads.map((lead) => `<li data-lead-ref="${esc(lead.slug)}"><a class="question-lead-title" href="/leads/${esc(lead.slug)}">${esc(lead.title)}</a>${leadFigureLine(lead)}</li>`).join("\n")}${thirdHtml}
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

function renderFilled({ text, figures }) {
  return text.split(FIGURE_MARK)
    .map((piece, index) => (index % 2
      ? `<span data-read-figure="${esc(figures[Number(piece)].name)}" data-read-value="${esc(figures[Number(piece)].value)}">${esc(figures[Number(piece)].shown)}</span>`
      : esc(piece)))
    .join("");
}

/** The record kinds a question reads, each named once. */
const kindsOf = (entry) => [...new Set(entry.record_kinds)];

function renderFunnelLine(entry, lead) {
  const read = entry.read_already.find((item) => item.lead === lead.slug);
  const sentence = read ? renderFilled(read.short) : esc(lead.title);
  return `<li data-lead-ref="${esc(lead.slug)}"><span class="question-funnel-num" data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</span><span class="question-funnel-what"><a href="/leads/${esc(lead.slug)}"${read ? ` data-read-lead="${esc(lead.slug)}"` : ""}>${sentence}</a>${funnelOutOf(lead)}</span></li>`;
}

const funnelOutOf = (lead) => `<span class="question-funnel-of">out of <span data-lead-out-of="${esc(lead.out_of)}">${esc(number(lead.out_of))}</span> ${esc(lead.out_of_label)}${lead.read_on ? ` · read ${day(lead.read_on)}` : ""}</span>`;

/** The third record of an opened row: one more line after the answering leads. */
function renderThirdLine({ record_kind: kind, lead, short, usual_explanation: explanation }) {
  return `<li data-lead-ref="${esc(lead.slug)}" data-third-record="${esc(kind)}" class="question-funnel-third"><span class="question-funnel-num" data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</span><span class="question-funnel-what"><span class="question-third-tag">Third record: ${esc(kind)}</span> <a href="/leads/${esc(lead.slug)}" data-read-lead="${esc(lead.slug)}">${renderFilled(short)}</a>${funnelOutOf(lead)}<span class="question-third-why">Usual explanation: ${esc(explanation)}</span></span></li>`;
}

/** One row of the index: closed it is the question, its record kinds and one figure; open it lists the leads and the steps. */
function renderQuestionRow(entry, position) {
  const kinds = kindsOf(entry);
  const headline = entry.headline
    ? ` <span aria-hidden="true">·</span> <b data-headline-lead="${esc(entry.headline.lead)}" data-headline-count="${esc(entry.headline.count)}" data-headline-out-of="${esc(entry.headline.out_of)}">${esc(number(entry.headline.count))} of ${esc(number(entry.headline.out_of))} ${esc(entry.headline.unit)}</b>`
    : "";
  const state = entry.state === "ready" ? "" : ' <span aria-hidden="true">·</span> One join away';
  const gapHtml = entry.not_yet_read_together
    ? `<p class="question-gap" data-question-gap><b>Not yet read together:</b> ${esc(entry.not_yet_read_together)}</p>\n`
    : "";
  const third = entry.third_record;
  const lines = [...entry.leads.map((lead) => renderFunnelLine(entry, lead)), ...(third ? [renderThirdLine(third)] : [])];
  const leadsHtml = lines.length
    ? `<ol class="question-funnel" data-question-leads>\n${lines.join("\n")}\n</ol>\n`
    : "";
  const thirdClosed = third
    ? `<span class="question-row-third" data-third-lead="${esc(third.lead.slug)}"><b>+ ${esc(third.record_kind)}:</b> ${renderFilled(third.short)}</span>`
    : "";
  return `<li class="question-row" id="${esc(entry.id)}" data-question-row="${esc(entry.id)}" data-question-state="${esc(entry.state)}" data-kinds="${esc(kinds.join("|"))}"><div class="question-row-head"><h3 class="question-row-title" id="${esc(entry.id)}-question">${esc(entry.question)}</h3><span class="question-row-meta"><span class="question-row-kinds">${esc(kinds.join(" × "))}</span>${headline}${state}</span>${thirdClosed}</div>
<details${position === 0 ? " open" : ""}>
<summary aria-labelledby="${esc(entry.id)}-question"><span class="sr-only">Open</span></summary>
<div class="question-row-body">
${gapHtml}${leadsHtml}<h4>${entry.read_already.length ? "Left for a reader" : "First steps"}</h4>
<ol class="question-left">
${entry.steps.map((step) => `<li>${esc(step)}</li>`).join("\n")}
</ol>
</div>
</details></li>`;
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

function renderEarlierFold(id, title, count, lede, body) {
  return `<li class="question-fold"><div class="question-row-head"><h2 id="${id}">${title}</h2><span class="question-row-meta">${count} ${count === 1 ? "question" : "questions"}</span></div>
<details data-earlier-fold="${id}">
<summary aria-labelledby="${id}"><span class="sr-only">Open</span></summary>
<div class="question-fold-body">
<p class="questions-section-lede">${lede}</p>
${body}
</div>
</details></li>`;
}

const TO_CHECK_LEDE = "Earlier record checks kept here with what was read, what was found, the usual explanation, and what the count does not show.";
const SET_ASIDE_LEDE = "These questions were tested and the records did not support a pattern. They are listed so you know what has been checked.";

const hasThirdRecord = (questions) => questions.some((entry) => entry.third_record);

/**
 * The question rows. With no third record anywhere they are one list under one
 * heading. Otherwise the questions read against a third record form the first
 * group and the rest the second; the first row of the page is the open one.
 */
function renderQuestionLists(questions) {
  if (!hasThirdRecord(questions)) {
    return `<section aria-labelledby="suggested-questions-heading" data-suggested-questions>
<div class="question-list-head" data-question-list-head><h2 id="suggested-questions-heading">Eighteen questions to take further</h2></div>
<ul class="question-list" id="questions">
${questions.map(renderQuestionRow).join("\n")}
</ul>
</section>`;
  }
  const three = questions.filter((entry) => entry.third_record);
  const two = questions.filter((entry) => !entry.third_record);
  const heading = (group, title, count) => `<h2 data-question-group-head="${group}">${title} <span class="question-group-count">${count}</span></h2>`;
  const list = (group, entries, offset) => `<ul class="question-list" data-question-group="${group}">
${entries.map((entry, position) => renderQuestionRow(entry, position + offset)).join("\n")}
</ul>`;
  return `<section aria-label="Questions to take further" data-suggested-questions>
<div class="question-list-head" data-question-list-head>${heading(3, THREE_RECORDS_HEADING, three.length)}</div>
<div id="questions">
${list(3, three, 0)}${two.length ? `
<div class="question-list-head">${heading(2, TWO_RECORDS_HEADING, two.length)}</div>
${list(2, two, three.length)}` : ""}
</div>
</section>`;
}

/** The body of /leads/questions/: the index that opens in place. */
function renderIndexMain(view, leadsDoc) {
  const read = new Set(view.questions.map((entry) => entry.record_kinds).flat());
  const kinds = (Array.isArray(leadsDoc.record_kinds) ? leadsDoc.record_kinds : []).filter((kind) => read.has(kind));
  return `<header class="questions-header">
<h1>${TITLE}</h1>
<p class="questions-lede">Open a question to see what the public records show and what is left to do.</p>
<p class="questions-care">These are counts from public records. A count is a place to start asking, not a finding about any agency or vendor. <a href="${CONTACT_URL}">See something wrong?</a> · <a href="${LEAD_QUESTIONS_ALL_PATH}" data-lead-questions-all-link>${LEAD_QUESTIONS_ALL_LABEL}</a></p>
</header>
<div class="question-pick" id="question-pick" data-record-kinds="${esc(kinds.join("|"))}" hidden>
<p class="question-pick-label" id="question-pick-label">Show only questions that read</p>
<div class="question-chips" role="group" aria-labelledby="question-pick-label" data-question-chips></div>
</div>
<p class="question-status" id="question-status" role="status" aria-live="polite"></p>
${renderQuestionLists(view.questions)}
<section class="questions-section" aria-label="Earlier checks">
<ul class="question-list">
${renderEarlierFold("to-check", "Questions with something to check", view.folded.questions.length, TO_CHECK_LEDE, renderFoldedEntries(view.folded.questions))}
${renderEarlierFold("set-aside", "Checked and set aside", view.folded.set_aside.length, SET_ASIDE_LEDE, renderFoldedEntries(view.folded.set_aside, { aside: true }))}
</ul>
</section>`;
}

/** The body of /leads/questions/all/: the full text of every question, each open. */
function renderLongMain(view) {
  const readyCount = view.questions.filter((item) => item.state === "ready").length;
  const oneJoinCount = view.questions.filter((item) => item.state === "one join away").length;
  return `<header class="questions-header">
<h1>${TITLE}</h1>
<p class="questions-lede">Questions you can take further across New York City public records. Each question names the two record kinds it reads together, pulls current counts from the published lead file, says what has already been read together, and leaves the reader the steps that matching cannot do. ${oneJoinCount ? `${readyCount} are ready to open now and ${oneJoinCount} are one join away.` : `All ${readyCount} are ready to open now.`}</p>
</header>
<section class="questions-note" aria-labelledby="how-to-read">
<h2 id="how-to-read">How to read this page</h2>
<p>These are counts from public records. A count is a place to start asking, not a finding about any agency or vendor. Each figure comes from the published lead file on the day it was read, and official records may have changed since.</p>
<p>See something wrong? <a href="${CONTACT_URL}">Tell us how to fix it</a></p>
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
<p class="questions-section-lede">${TO_CHECK_LEDE}</p>
${renderFoldedEntries(view.folded.questions)}
</section>
<section class="questions-section" aria-labelledby="set-aside">
<h2 id="set-aside">Checked and set aside</h2>
<p class="questions-section-lede">${SET_ASIDE_LEDE}</p>
${renderFoldedEntries(view.folded.set_aside, { aside: true })}
</section>`;
}

/**
 * Render the question page. `allOnOnePage` builds the second address,
 * /leads/questions/all/, from the same view: the content is the same, every
 * question is open, and the page names itself as canonical.
 */
export function renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc, inputSha256 = "", allOnOnePage = false }) {
  const pageTitle = allOnOnePage ? `${TITLE}, all on one page` : TITLE;
  const pageUrl = allOnOnePage ? LEAD_QUESTIONS_ALL_URL : LEAD_QUESTIONS_URL;
  const view = buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc);
  const grouped = hasThirdRecord(view.questions);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle} · Leads · CityScroll</title>
<meta name="description" content="${esc(DESCRIPTION)}">
<link rel="canonical" href="${pageUrl}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${STYLE}${allOnOnePage ? "" : INDEX_STYLE}${grouped ? GROUP_STYLE : ""}</style>${inputSha256 ? `\n<meta name="input-sha256" content="${esc(inputSha256)}">` : ""}
<meta property="og:type" content="website"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${pageTitle} · Leads · CityScroll">
<meta property="og:description" content="${esc(DESCRIPTION)}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="https://cityscroll.org/assets/brand/cityscroll-social-card.png">
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="questions-doc${allOnOnePage ? "" : " questions-index"}">
<main id="main" tabindex="-1" data-lead-questions-page="1"${allOnOnePage ? ' data-lead-questions-all="1"' : ""}>
<nav class="questions-crumb" aria-label="Breadcrumb">
<a href="${LEADS_PAGE_PATH}">Leads</a><span class="questions-crumb-sep" aria-hidden="true">›</span>${allOnOnePage
    ? `<a href="${LEAD_QUESTIONS_PATH}">Suggested questions</a><span class="questions-crumb-sep" aria-hidden="true">›</span><span aria-current="page">${LEAD_QUESTIONS_ALL_LABEL}</span>`
    : '<span aria-current="page">Suggested questions</span>'}
</nav>
${allOnOnePage ? renderLongMain(view) : renderIndexMain(view, leadsDoc)}
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>${allOnOnePage ? "" : `\n<script>${indexScript(grouped)}</script>`}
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
