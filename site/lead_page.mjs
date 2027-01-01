// The page for one lead: where two published record sets disagree, read start
// to finish without leaving the page.
//
// Made on request from the committed lead file (site/data/leads.json) through
// projectLeadDetail in capabilities/leads.mjs, so the page and an assistant
// always report the same counts, breakdowns, rules and limits. Published cases
// behind a lead are read from the data plane through executeLeadCases and
// leadCasesProvider so the table, the CSV download and GET /leads/<slug>/cases
// always return the same ids in the same order.

import {
  DATED_PAGE_CACHE_CONTROL,
  LEAD_HISTORY_OBJECTS_PREFIX,
  LEAD_HISTORY_PATH,
  buildDatedBandModel,
  parseCivilDay,
  resolveLeadHistoryDay,
} from "../capabilities/lead_history.mjs";
import { LEAD_CHANGES_PATH, summarizeLeadChanges } from "../capabilities/lead_changes.mjs";
import {
  LEAD_CASES_DATA_PREFIX,
  LEAD_CASES_INDEX_PATH,
  LEAD_CASE_GROUP_SCHEMA,
  LEAD_LABEL_MEANINGS,
  LEAD_MATCH_STATUSES,
  DAILY_LEAD_CASE_SLUGS,
  LEADS_LIMITS,
  executeLeadCases,
  leadCasesProvider,
  leadPageUrl,
  projectLeadDetail,
  projectLeadsOverview,
} from "../capabilities/leads.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import { ADD_TO_THREAD_STYLE, renderAddToThreadControl } from "./add_to_thread.mjs";
import { buildLeadAssistantPrompts, renderAssistantPromptsSection } from "./assistant_prompts.mjs";
import { renderLeadCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";
import { crossingHref, LEADS_PAGE_DATA_PATH, LEADS_PAGE_PATH, leadShare } from "./leads_page.mjs";
import { OVERSIGHT_TO_LEAD_SLUGS } from "./oversight_pages.mjs";
import {
  RETROACTIVE_PANELS_STYLE,
  renderRetroactiveLivePanelsHtml,
  renderRetroactiveLivePanelsScript,
} from "./retroactive_live_panels.mjs";
import { renderVideoCardSvg } from "./video_card.mjs";
import { LEAD_QUESTIONS_PATH, questionsForLead } from "./lead_questions_page.mjs";
import leadQuestionsData from "./data/lead_questions.json" with { type: "json" };

export { OVERSIGHT_TO_LEAD_SLUGS };

const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });
const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const CSV_FORMULA_PREFIX = /^(?:[\t\r\n ]*[=+\-@]|[\t\r])/;

function isCivilDay(value) {
  if (typeof value !== "string" || value.length !== 10 || value[4] !== "-" || value[7] !== "-") return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

const LABEL_TITLES = Object.freeze({
  accepted: "Accepted",
  candidate: "Candidate",
  contradicted: "Contradicted",
  shared_name: "Shared name",
});

export const LEAD_CASES_CSV_COLUMNS = Object.freeze([
  "id", "date", "agency", "title", "statement", "label", "case_url", "record_url",
]);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const number = (value) => FORMAT_NUMBER.format(value);
const kindSlug = (kind) => String(kind).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const crossSlug = (kinds) => kinds.map(kindSlug).join(",");
const crossingPairKey = (kinds) => [...kinds].sort().join("|");
const day = (civilDay) => `<time datetime="${esc(civilDay)}">${esc(FORMAT_DAY.format(new Date(`${civilDay}T00:00:00Z`)))}</time>`;
const crossingLabel = ([first, second]) => (first === second ? `${first} × ${second}` : `${first} × ${second}`);

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-body)}
.lead-doc{max-width:920px;margin:auto;padding:0 28px 72px}
.lead-doc h1,.lead-doc h2,.lead-doc h3{font-family:var(--font-display);letter-spacing:-.01em;line-height:1.18;margin:0;overflow-wrap:anywhere}
.lead-doc p{margin:0}
.lead-doc a{color:var(--color-action);text-underline-offset:3px}
.lead-doc a:hover{color:var(--color-action-hover)}
.lead-doc .sr-only{position:absolute;left:0;top:0;display:block;width:1px;max-width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.lead-crumb{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:24px;font:500 .875rem/1.4 var(--ui);color:var(--muted)}
.lead-crumb a{color:var(--ink-soft);text-decoration:none}
.lead-crumb a:hover{color:var(--color-action);text-decoration:underline}
.lead-crumb-sep{color:var(--muted)}
.lead-header{padding:16px 0 8px}
.lead-header h1{font-size:clamp(1.85rem,4.4vw,2.75rem);letter-spacing:-.02em;line-height:1.1}
.lead-out-of{margin-top:14px!important;font-size:1.05rem;line-height:1.5;color:var(--ink-soft)}
.lead-out-of b{color:var(--ink);font-weight:600}
.lead-new-since{margin-top:8px!important;font:600 .9rem/1.45 var(--ui);color:var(--color-brand)}
.lead-actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px}
.lead-follow-link{display:inline-flex;align-items:center;min-height:38px;padding:6px 14px;border-radius:8px;background:var(--color-action);color:var(--card)!important;font:600 .9rem/1.3 var(--ui);text-decoration:none}
.lead-follow-link:hover{background:var(--color-action-hover);color:var(--card)!important}
.lead-feed-link{display:inline-flex;align-items:center;min-height:38px;padding:6px 12px;border-radius:8px;border:1px solid var(--rule-strong);background:var(--card);color:var(--ink-soft)!important;font:500 .88rem/1.3 var(--ui);text-decoration:none}
.lead-feed-link:hover{border-color:var(--color-action);color:var(--color-action)!important}
.lead-section{margin-top:28px}
.lead-section h2{font-size:1.3rem}
.lead-section h3{font-size:1rem;margin-top:16px}
.lead-card{position:relative;background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:20px 22px}
.lead-stack{display:flex;gap:3px;height:16px;margin-top:14px;border-radius:6px;overflow:hidden;background:var(--paper-2)}
.lead-seg{display:block;height:100%;min-width:4px}
.lead-seg-accent{background:var(--color-action)}
.lead-seg-caution{background:#b8841f}
.lead-seg-neutral{background:#8c96a6}
.lead-legend{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px 20px;list-style:none;margin:14px 0 0;padding:0}
.lead-legend li{display:flex;align-items:baseline;gap:8px;font-size:.92rem;line-height:1.4;color:var(--ink-soft)}
.lead-swatch{flex:none;display:inline-block;width:12px;height:12px;border-radius:3px;transform:translateY(1px)}
.lead-legend b{color:var(--ink);font-weight:600}
.lead-legend-share{color:var(--muted);white-space:nowrap}
.lead-list{margin:12px 0 0;padding-left:20px}
.lead-list li{margin-top:8px;color:var(--ink-soft)}
.lead-list li:first-child{margin-top:0}
.lead-sources{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:10px}
.lead-sources li{padding:12px 14px;background:var(--card);border:1px solid var(--rule);border-radius:10px;font-size:.95rem;color:var(--ink-soft)}
.lead-source-pub{display:block;margin-top:3px;font-size:.875rem;color:var(--muted)}
.lead-rule-quote{margin:12px 0 0;padding:12px 16px;border-left:3px solid var(--color-brand);background:var(--paper);border-radius:0 8px 8px 0;color:var(--ink)}
.lead-rule-cite{margin-top:10px!important;font-size:.9rem;color:var(--muted)}
.lead-label-list{margin:14px 0 0;display:grid;gap:12px}
.lead-label-row{padding-top:10px;border-top:1px solid var(--rule)}
.lead-label-row:first-child{padding-top:0;border-top:0}
.lead-label-row dt{display:flex;align-items:center;gap:8px;font-weight:600;color:var(--ink)}
.lead-label-row dd{margin:4px 0 0;font-size:.92rem;color:var(--ink-soft)}
.lead-badge{display:inline-block;font:600 .75rem/1.4 var(--ui);letter-spacing:.03em;border-radius:5px;padding:2px 8px;border:1px solid var(--rule-strong);background:var(--paper);white-space:nowrap}
.lead-badge-accepted{color:var(--color-brand);background:var(--cs-action-tint);border-color:var(--cs-action-tint-border)}
.lead-badge-candidate{color:#7c5200;background:#fdf6e3;border-color:#e4c87a}
.lead-badge-contradicted{color:#6f2323;background:#fdf0f0;border-color:#e2b4b4}
.lead-badge-shared_name{color:var(--ink-soft);background:var(--paper-2);border-color:var(--rule-strong)}
.lead-cases-bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:10px 16px;margin-top:12px}
.lead-cases-count{font-size:.92rem;color:var(--ink-soft)}
.lead-cases-count b{color:var(--ink);font-weight:600}
.lead-csv-link{display:inline-flex;align-items:center;min-height:36px;padding:4px 12px;border:1px solid var(--rule-strong);border-radius:8px;background:var(--paper);font:600 .85rem/1.3 var(--ui);text-decoration:none}
.lead-csv-link:hover{border-color:var(--color-action);background:var(--cs-action-tint)}
.lead-cases-scroll{margin-top:12px;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--rule);border-radius:10px;background:var(--paper)}
.lead-cases-scroll:focus-visible{outline:2px solid var(--color-action);outline-offset:2px}
.lead-cases-table{width:100%;min-width:640px;border-collapse:collapse;font-size:.9rem;line-height:1.45}
.lead-cases-table th{text-align:left;font:600 .75rem/1.3 var(--ui);letter-spacing:.04em;text-transform:uppercase;color:var(--muted);padding:10px 12px;border-bottom:1px solid var(--rule);background:var(--paper-2);white-space:nowrap}
.lead-cases-table td{padding:10px 12px;border-top:1px solid var(--rule);vertical-align:top;color:var(--ink-soft)}
.lead-cases-table tbody tr:first-child td{border-top:0}
.lead-cases-table td:first-child{white-space:nowrap;color:var(--ink)}
.lead-cases-record{font-weight:600}
.lead-pager{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin-top:14px;font:500 .875rem/1.4 var(--ui);color:var(--muted)}
.lead-pager-links{display:flex;gap:10px;align-items:center}
.lead-pager a{display:inline-flex;align-items:center;min-height:36px;padding:4px 12px;border:1px solid var(--rule-strong);border-radius:8px;background:var(--paper);text-decoration:none;font-weight:600}
.lead-pager a:hover{border-color:var(--color-action);background:var(--cs-action-tint)}
.lead-cases-note{margin-top:12px!important;font-size:.95rem;color:var(--ink-soft)}
.lead-cases-note code{font-family:var(--font-mono,monospace);font-size:.88em;background:var(--paper-2);padding:1px 5px;border-radius:4px}
.lead-related{margin:10px 0 0;padding-left:20px}
.lead-related li{margin-top:6px}
.lead-crossing-link{margin-top:14px!important;font-size:.95rem}
.lead-dated-band{margin-top:20px;padding:14px 18px;border:1px solid var(--cs-action-tint-border);border-left:4px solid var(--color-brand);border-radius:10px;background:var(--cs-action-tint);font-size:.95rem;color:var(--ink)}
.lead-dated-band p+p{margin-top:6px}
.lead-dated-band-change{color:var(--ink-soft)}
.lead-doc .cite-reproduce{margin-top:32px}
.assistant-prompts{margin-top:28px;background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:16px 20px}
.assistant-prompts-summary{cursor:pointer;font:600 1.05rem/1.4 var(--font-display);color:var(--ink)}
.assistant-prompts-body{margin-top:14px}
.assistant-prompts-guide{font-size:.93rem;color:var(--ink-soft)}
.assistant-prompt-grid{display:grid;gap:16px;margin-top:14px}
.assistant-prompt-card{padding:14px 16px;background:var(--paper);border:1px solid var(--rule);border-radius:10px}
.assistant-prompt-card h3{font-size:1rem;margin:0 0 8px}
.assistant-prompt-text{margin:0 0 10px;padding:12px;border-radius:8px;background:var(--paper-2);border:1px solid var(--rule);font:400 .85rem/1.5 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--ink)}
.lead-doc .node-footer{margin-top:48px}
${ADD_TO_THREAD_STYLE}
@media(max-width:720px){
.lead-doc{padding:0 18px 56px}
.lead-card{padding:16px 18px}
.lead-legend{grid-template-columns:1fr}
}
`;

function readDates(lead) {
  return [...new Set(lead.what_was_read.map((reading) => reading.read_on))].sort();
}

function readOnPhrase(days) {
  if (!days.length) return "";
  if (days.length === 1) return `read on ${day(days[0])}`;
  return `read on ${day(days[0])} to ${day(days.at(-1))}`;
}

/** Neutralize spreadsheet formula triggers before RFC 4180 CSV quoting. */
export function csvCell(value) {
  let text = String(value ?? "");
  if (CSV_FORMULA_PREFIX.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

/** Render a lead's published cases as RFC 4180 CSV with formula-guarded cells. */
export function renderLeadCasesCsv(cases) {
  const header = LEAD_CASES_CSV_COLUMNS.join(",");
  const rows = cases.map((item) => [
    item.id,
    item.date ?? "",
    item.agency ?? "",
    item.title ?? "",
    item.statement ?? "",
    item.label ?? "",
    `https://cityscroll.org/case/${item.id}`,
    item.record_url ?? "",
  ].map(csvCell).join(","));
  return `${[header, ...rows].join("\r\n")}\r\n`;
}

function partsSectionHtml(lead) {
  const positive = lead.parts.filter((part) => part.value > 0);
  const segments = positive
    .map((part) => `<span class="lead-seg lead-seg-${esc(part.tone)}" style="flex:${part.value}"></span>`)
    .join("");
  const legend = lead.parts.map((part) => {
    const share = leadShare(part.value, lead.out_of);
    return `<li><i class="lead-swatch lead-seg-${esc(part.tone)}" aria-hidden="true"></i><span><b data-lead-part-value="${esc(part.value)}">${esc(number(part.value))}</b> ${esc(part.label)}${share ? ` <span class="lead-legend-share">(${esc(share)})</span>` : ""}</span></li>`;
  }).join("\n");
  const rows = lead.parts.map((part) => {
    const share = leadShare(part.value, lead.out_of);
    return `<tr><th scope="row">${esc(part.label)}</th><td>${esc(number(part.value))}</td><td>${esc(share)}</td></tr>`;
  }).join("\n");
  return `<section class="lead-section lead-card" id="breakdown" aria-labelledby="lead-parts-heading" data-lead-breakdown>
<h2 id="lead-parts-heading">Breakdown of the ${esc(number(lead.out_of))} ${esc(lead.out_of_label)}</h2>
<div class="lead-stack" aria-hidden="true">${segments}</div>
<ul class="lead-legend" data-lead-legend>
${legend}
</ul>
<table class="sr-only" data-lead-parts-table>
<caption>Parts of the ${esc(number(lead.out_of))} ${esc(lead.out_of_label)}</caption>
<thead><tr><th scope="col">Part</th><th scope="col">Count</th><th scope="col">Share</th></tr></thead>
<tbody>
${rows}
</tbody>
<tfoot><tr><th scope="row">Total</th><td>${esc(number(lead.out_of))}</td><td>100%</td></tr></tfoot>
</table>
</section>`;
}

function nameMatchesSectionHtml(lead) {
  if (!lead.status_counts) return "";
  const items = LEAD_MATCH_STATUSES.map((status) => {
    const value = Number(lead.status_counts[status] ?? 0);
    return `<div class="lead-label-row"><dt><span class="lead-badge lead-badge-${status}">${esc(LABEL_TITLES[status])}</span> <b data-lead-status-count="${status}">${esc(number(value))}</b></dt><dd>${esc(LEAD_LABEL_MEANINGS[status])}</dd></div>`;
  }).join("\n");
  return `<section class="lead-section lead-card" id="name-matches" aria-labelledby="lead-labels-heading" data-lead-labels>
<h2 id="lead-labels-heading">Name-match labels</h2>
<dl class="lead-label-list">
${items}
</dl>
</section>`;
}

function whatWasReadHtml(lead) {
  const items = lead.what_was_read.map((reading) => {
    const link = officialSourceLink({
      href: reading.url,
      label: reading.source,
      escape: esc,
      newTabLabel: "(opens in new tab)",
    });
    return `<li>${link}<span class="lead-source-pub">${esc(reading.publisher)} · Read ${day(reading.read_on)}</span></li>`;
  }).join("\n");
  return `<section class="lead-section" id="what-was-read" aria-labelledby="what-was-read-heading" data-lead-sources>
<h2 id="what-was-read-heading">What was read</h2>
<ul class="lead-sources">
${items}
</ul>
</section>`;
}

function ruleSectionHtml(lead) {
  if (!lead.rule) return "";
  const cite = lead.rule.url
    ? officialSourceLink({ href: lead.rule.url, label: lead.rule.citation, escape: esc, newTabLabel: "(opens in new tab)" })
    : esc(lead.rule.citation);
  return `<section class="lead-section lead-card" id="the-rule" aria-labelledby="the-rule-heading" data-lead-rule>
<h2 id="the-rule-heading">The rule</h2>
<blockquote class="lead-rule-quote"><p>${esc(lead.rule.text)}</p></blockquote>
<p class="lead-rule-cite">Citation: ${cite}</p>
</section>`;
}

function bulletsSectionHtml(id, heading, items) {
  if (!Array.isArray(items) || !items.length) return "";
  return `<section class="lead-section lead-card" id="${esc(id)}" aria-labelledby="${esc(id)}-heading">
<h2 id="${esc(id)}-heading">${esc(heading)}</h2>
<ul class="lead-list">
${items.map((item) => `<li>${esc(item)}</li>`).join("\n")}
</ul>
</section>`;
}

const casePageHref = (slug, pageNum) => (pageNum <= 1 ? `/leads/${slug}#cases` : `/leads/${slug}?page=${pageNum}#cases`);

function casesSectionHtml(lead, casesState) {
  if (casesState?.status === "refreshing") {
    return `<section class="lead-section lead-card" id="cases" aria-labelledby="lead-cases-heading" data-lead-cases="refreshing">
<h2 id="lead-cases-heading">The cases</h2>
<p class="lead-cases-note">The list is being refreshed.</p>
</section>`;
  }

  if (casesState?.status === "out_of_range") {
    const pages = casesState.pages || 1;
    return `<section class="lead-section lead-card" id="cases" aria-labelledby="lead-cases-heading" data-lead-cases="out-of-range">
<h2 id="lead-cases-heading">The cases</h2>
<div class="lead-cases-bar">
<p class="lead-cases-count" data-lead-cases-count="${esc(casesState.count ?? lead.count)}"><b>${esc(number(casesState.count ?? lead.count))}</b> cases in ${esc(number(pages))} ${pages === 1 ? "page" : "pages"}.</p>
<a class="lead-csv-link" href="/leads/${esc(lead.slug)}/cases.csv" data-lead-csv>Download all ${esc(number(casesState.count ?? lead.count))} as CSV</a>
</div>
<p class="lead-cases-note">That page is past the end of the list. <a href="${esc(casePageHref(lead.slug, 1))}">Go to the first page</a>.</p>
</section>`;
  }

  if (casesState?.status === "available") {
    const result = casesState.result;
    const rows = Array.isArray(result.cases) ? result.cases : [];
    const pageNum = result.page || 1;
    const pageSize = result.page_size || LEADS_LIMITS.casePageSize;
    const start = rows.length ? (pageNum - 1) * pageSize + 1 : 0;
    const end = rows.length ? start + rows.length - 1 : 0;
    const readNote = isCivilDay(result.read_on) ? ` · Read ${day(result.read_on)}` : "";
    const orderNote = result.order ? `, ${esc(result.order)}` : "";
    const listedCount = Number.isSafeInteger(result.case_count) ? result.case_count : lead.count;
    const movedNote = listedCount !== lead.count
      ? ` The lead figure is ${esc(number(lead.count))}. This list has ${esc(number(listedCount))} rows in the latest case files.`
      : "";
    const countLine = rows.length
      ? `Showing ${esc(number(start))}–${esc(number(end))} of <b data-lead-cases-count="${esc(listedCount)}">${esc(number(listedCount))}</b> cases${orderNote}${readNote}.${movedNote}`
      : `<b data-lead-cases-count="${esc(listedCount)}">${esc(number(listedCount))}</b> cases${orderNote}${readNote}.${movedNote}`;

    const tableRows = rows.map((item) => {
      const dateCell = isCivilDay(item.date) ? day(item.date) : esc(item.date || "—");
      const agencyCell = esc(item.agency || "—");
      const labelTitle = LABEL_TITLES[item.label] || item.label || "";
      const labelCell = item.label
        ? `<span class="lead-badge lead-badge-${esc(item.label)}">${esc(labelTitle)}</span>`
        : "—";
      const recordLink = `<a class="lead-cases-record" href="/case/${esc(item.id)}">${esc(item.title || item.id)}</a>`;
      const differs = esc(item.statement || "—");
      return `<tr data-case-id="${esc(item.id)}"><td>${dateCell}</td><td>${agencyCell}</td><td>${recordLink}</td><td>${differs}</td><td>${labelCell}</td></tr>`;
    }).join("\n");

    const pager = result.pages > 1
      ? `<nav class="lead-pager" aria-label="Case pages" data-lead-cases-pager>
<span>Page ${esc(number(pageNum))} of ${esc(number(result.pages))}</span>
<div class="lead-pager-links">
${pageNum > 1 ? `<a href="${esc(casePageHref(lead.slug, pageNum - 1))}" rel="prev">Previous</a>` : ""}
${result.next_page ? `<a href="${esc(casePageHref(lead.slug, result.next_page))}" rel="next">Next</a>` : ""}
</div>
</nav>`
      : "";

    return `<section class="lead-section lead-card" id="cases" aria-labelledby="lead-cases-heading" data-lead-cases="available">
<h2 id="lead-cases-heading">The cases</h2>
<div class="lead-cases-bar">
<p class="lead-cases-count">${countLine}</p>
<a class="lead-csv-link" href="/leads/${esc(lead.slug)}/cases.csv" data-lead-csv>Download all ${esc(number(listedCount))} as CSV</a>
</div>
<div class="lead-cases-scroll" data-lead-cases-scroll tabindex="0">
<table class="lead-cases-table" data-lead-cases-table>
<thead>
<tr>
<th scope="col">Date</th>
<th scope="col">Agency</th>
<th scope="col">Record</th>
<th scope="col">What differs</th>
<th scope="col">Label</th>
</tr>
</thead>
<tbody>
${tableRows}
</tbody>
</table>
</div>
${pager}
</section>`;
  }

  const primarySource = lead.what_was_read[0];
  const sourceFallback = primarySource
    ? ` or read the source directly: ${officialSourceLink({
      href: primarySource.url,
      label: primarySource.source,
      escape: esc,
      newTabLabel: "(opens in new tab)",
    })}`
    : "";
  const daily = DAILY_LEAD_CASE_SLUGS.includes(lead.slug);
  const absent = daily
    ? "The daily list for this lead is not in the published case files yet."
    : "The records behind this count are not published as a list yet.";
  return `<section class="lead-section lead-card" id="cases" aria-labelledby="lead-cases-heading" data-lead-cases="unavailable"${daily ? ' data-lead-cases-daily="1"' : ""}>
<h2 id="lead-cases-heading">The cases</h2>
<p class="lead-cases-note">${absent} Ask through the <a href="/use-with-ai/">connector</a> (<code>get_case</code> with lead <code>${esc(lead.slug)}</code>)${sourceFallback}.</p>
</section>`;
}

function goDeeperHtml(lead, siblings, questionsDoc = leadQuestionsData) {
  const narratives = Array.isArray(lead.narratives) ? lead.narratives : [];
  const linkedQuestions = questionsForLead(questionsDoc, lead.slug);
  const items = [];
  const seenHrefs = [];
  for (const question of linkedQuestions) {
    if (seenHrefs.includes(question.href)) continue;
    seenHrefs.push(question.href);
    const suffix = question.state === "one join away" ? " (one join away)" : "";
    items.push(`<li><a href="${esc(question.href)}">${esc(question.question)}</a>${esc(suffix)}</li>`);
  }
  for (const entry of narratives) {
    if (typeof entry === "string") {
      items.push(`<li>${esc(entry)}</li>`);
      continue;
    }
    const label = entry?.title || entry?.question || entry?.slug || "";
    const href = typeof entry?.href === "string" && entry.href.startsWith("/") ? entry.href : "";
    if (href && seenHrefs.includes(href)) continue;
    if (href) seenHrefs.push(href);
    items.push(href ? `<li><a href="${esc(href)}">${esc(label)}</a></li>` : `<li>${esc(label)}</li>`);
  }
  const narrativeHtml = items.length
    ? `<h3>Questions this lead belongs to</h3>\n<ul class="lead-related" data-lead-questions>\n${items.join("\n")}\n</ul>`
    : "";
  const crossing = crossingLabel(lead.record_kinds);
  const siblingsHtml = siblings.length
    ? `<h3>Other leads in ${esc(crossing)}</h3>\n<ul class="lead-related">\n${siblings.map((other) => `<li><a href="/leads/${esc(other.slug)}">${esc(other.title)}</a></li>`).join("\n")}\n</ul>`
    : "";
  return `<section class="lead-section" id="go-deeper" aria-labelledby="go-deeper-heading" data-lead-go-deeper>
<h2 id="go-deeper-heading">Go deeper</h2>
${narrativeHtml}
${siblingsHtml}
<p class="lead-crossing-link"><a href="${esc(crossingHref(lead.record_kinds))}#leads">See all leads in ${esc(crossing)}</a> · <a href="${LEAD_QUESTIONS_PATH}">Suggested questions</a> · <a href="${LEADS_PAGE_PATH}">All leads</a></p>
</section>`;
}

function datedBandHtml(dated) {
  if (!dated) return "";
  return `<aside class="lead-dated-band" aria-label="Historical snapshot" data-dated-band data-requested-day="${esc(dated.requested_day)}" data-resolved-day="${esc(dated.resolved_day)}" data-latest-day="${esc(dated.latest_day)}"${dated.count_then !== null ? ` data-count-then="${esc(dated.count_then)}"` : ""}${dated.count_now !== null ? ` data-count-now="${esc(dated.count_now)}"` : ""}>
<p>As read on ${day(dated.resolved_day)}. The newest read is ${day(dated.latest_day)}: <a href="${esc(dated.plain_href)}">${esc(dated.latest_title)}</a>.</p>
${dated.nearest_note ? `<p data-dated-nearest>${esc(dated.nearest_note)}</p>` : ""}
${dated.change_line ? `<p class="lead-dated-band-change" data-dated-change>${esc(dated.change_line)}</p>` : ""}
</aside>`;
}

/** Render one lead page from the published lead file, or null when the slug is absent. */
export function renderLeadDetailPage(document, slug, { inputSha256 = "", dated = null, changes = null, cases = null, env = null, externalBridge = null, questions = leadQuestionsData } = {}) {
  let lead;
  try {
    lead = projectLeadDetail(document, slug);
  } catch {
    return null;
  }
  if (!lead) return null;

  let newSinceHtml = "";
  if (!dated && changes) {
    const summary = summarizeLeadChanges(document, changes);
    const entry = summary.by_slug[lead.slug];
    if (entry && entry.new_count > 0 && entry.since_date) {
      newSinceHtml = `\n<p class="lead-new-since" data-lead-new-since="${esc(entry.since_date)}" data-lead-new-count="${esc(entry.new_count)}">${esc(number(entry.new_count))} new since ${day(entry.since_date)}</p>`;
    }
  }

  const overview = projectLeadsOverview(document);
  const pair = crossingPairKey(lead.record_kinds);
  const siblings = Object.values(overview.leads)
    .filter((candidate) => candidate.slug !== lead.slug && crossingPairKey(candidate.record_kinds) === pair);
  const days = readDates(lead);
  const canonicalUrl = leadPageUrl(lead.slug);
  const readDay = dated?.resolved_day || days.at(-1) || lead.generated_at || "";
  const datedDay = dated?.resolved_day || parseCivilDay(lead.generated_at) || days.at(-1) || "";
  const datedUrl = datedDay ? `${canonicalUrl}@${datedDay}` : canonicalUrl;
  const cardSvgPath = dated?.resolved_day
    ? `/leads/${lead.slug}@${dated.resolved_day}/card.svg`
    : `/leads/${lead.slug}/card.svg`;
  const cardSvgUrl = `https://cityscroll.org${cardSvgPath}`;
  const description = `${number(lead.count)} out of ${number(lead.out_of)} ${lead.out_of_label}.`;
  const citeRow = renderLeadCiteOrReproduce({
    title: lead.title,
    plainUrl: canonicalUrl,
    datedUrl,
    readDate: readDay || null,
    sources: (lead.what_was_read || []).map((reading) => ({
      publisher: reading.publisher,
      record: reading.source,
      address: reading.url,
      date_read: reading.read_on,
    })),
    cardSvgHref: cardSvgPath,
    downloadStem: lead.slug,
    headingId: "lead-cite-heading",
  });
  let assistantHtml = "";
  if (Array.isArray(lead.would_settle_it) && lead.would_settle_it.length && Array.isArray(lead.ordinary_explanations) && lead.ordinary_explanations.length) {
    assistantHtml = renderAssistantPromptsSection({
      prompts: buildLeadAssistantPrompts({ lead, datedUrl }),
    });
  }
  const crossing = crossingLabel(lead.record_kinds);
  const hasRetroactivePanels = lead.slug === "retroactive-registration";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(lead.title)}${dated ? ` · As read on ${esc(dated.read_date_label)}` : ""} · Leads · CityScroll</title>
<meta name="description" content="${esc(description)}">${dated ? '\n<meta name="robots" content="noindex">' : ""}
<link rel="canonical" href="${esc(canonicalUrl)}">
<link rel="alternate" type="application/atom+xml" title="${esc(lead.title)} · Atom feed" href="/leads/${esc(lead.slug)}/feed.xml">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${STYLE}${hasRetroactivePanels ? RETROACTIVE_PANELS_STYLE : ""}</style>${inputSha256 ? `\n<meta name="input-sha256" content="${esc(inputSha256)}">` : ""}
<meta name="leads-published" content="${esc(lead.generated_at)}">
<meta property="og:type" content="article"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${esc(lead.title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonicalUrl)}">
<meta property="og:image" content="${esc(cardSvgUrl)}">
<meta property="og:image:width" content="1920">
<meta property="og:image:height" content="1080">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${esc(cardSvgUrl)}">
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="lead-doc">
<main id="main" tabindex="-1" data-lead-page="${esc(lead.slug)}"${dated ? ' data-dated-address="1"' : ""} data-mismatch="${esc(kindSlug(lead.mismatch_kind))}" data-cross="${esc(crossSlug(lead.record_kinds))}">
${datedBandHtml(dated)}
<nav class="lead-crumb" aria-label="Breadcrumb">
<a href="${LEADS_PAGE_PATH}">Leads</a><span class="lead-crumb-sep" aria-hidden="true">›</span><a href="${esc(crossingHref(lead.record_kinds))}#leads">${esc(crossing)}</a><span class="lead-crumb-sep" aria-hidden="true">›</span><a href="${LEADS_PAGE_PATH}?mismatch=${esc(kindSlug(lead.mismatch_kind))}#leads">${esc(lead.mismatch_kind)}</a>
</nav>
<header class="lead-header">
<h1>${esc(lead.title)}</h1>
<p class="lead-out-of" data-lead-read="${esc(days.join(" "))}"><b data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</b> out of <b data-lead-out-of="${esc(lead.out_of)}">${esc(number(lead.out_of))}</b> ${esc(lead.out_of_label)}, ${readOnPhrase(days)}.</p>${newSinceHtml}
<div class="lead-actions"><a class="lead-follow-link" href="/following/?lens=lead&amp;lead_slug=${esc(lead.slug)}" data-follow-lead="${esc(lead.slug)}">Follow this lead</a><a class="lead-feed-link" href="/leads/${esc(lead.slug)}/feed.xml" data-lead-feed-link>Atom feed</a></div>
${renderAddToThreadControl({ address: canonicalUrl, env, externalBridge })}
</header>
${partsSectionHtml(lead)}
${nameMatchesSectionHtml(lead)}
${whatWasReadHtml(lead)}
${ruleSectionHtml(lead)}
${bulletsSectionHtml("ordinary-explanation", "The ordinary explanation", lead.ordinary_explanations)}
${bulletsSectionHtml("does-not-show", "What this does not show", lead.does_not_show)}
${bulletsSectionHtml("would-settle-it", "What would settle it", lead.would_settle_it)}
${casesSectionHtml(lead, cases)}
${hasRetroactivePanels ? renderRetroactiveLivePanelsHtml() : ""}
${goDeeperHtml(lead, siblings, questions)}
${assistantHtml}
${citeRow}
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>
<script type="module" src="/cite_or_reproduce_client.mjs"></script>
<script type="module" src="/add_to_thread_client.mjs"></script>${hasRetroactivePanels ? `\n${renderRetroactiveLivePanelsScript()}` : ""}
</body></html>
`;
}

/** Render the 1920x1080 SVG video card for one lead, or null if absent. */
export function renderLeadCardSvg(document, slug, { resolvedDay = null } = {}) {
  let lead;
  try {
    lead = projectLeadDetail(document, slug);
  } catch {
    return null;
  }
  if (!lead) return null;
  const days = readDates(lead);
  const readDay = resolvedDay || days.at(-1) || lead.generated_at || "";
  const datedDay = resolvedDay || parseCivilDay(lead.generated_at) || days.at(-1) || "";
  const canonicalUrl = leadPageUrl(lead.slug);
  const datedUrl = datedDay ? `${canonicalUrl}@${datedDay}` : canonicalUrl;
  const outOfLine = `${number(lead.count)} out of ${number(lead.out_of)} ${lead.out_of_label}`;
  return renderVideoCardSvg({
    title: lead.title,
    outOfLine,
    readDate: readDay,
    datedUrl,
  });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Published case store backed by Pages' publishedFile reader. Memoizes index
 * and file reads per request so paging or full-CSV export opens each file once.
 */
export function createPagesLeadCasesStore(readDataPlane) {
  let cachedIndex = null;
  const pageCache = new Map();
  const readJson = async (path, { keepBytes = false } = {}) => {
    const response = await readDataPlane(`/${path}`);
    if (!response) throw new Error(`data plane unavailable for ${path}`);
    if (response.status === 404) throw Object.assign(new Error(`not found: ${path}`), { status: 404 });
    if (!response.ok) throw Object.assign(new Error(`status ${response.status} for ${path}`), { status: response.status });
    const text = await response.text();
    const payload = JSON.parse(text);
    return keepBytes ? { payload, text } : { payload };
  };
  return {
    async index() {
      if (!cachedIndex) {
        const { payload, text } = await readJson(LEAD_CASES_INDEX_PATH, { keepBytes: true });
        cachedIndex = { document: payload, sha256: await sha256Hex(text) };
      }
      return cachedIndex;
    },
    async page(slug, pageNum) {
      const key = `${slug}/${pageNum}`;
      if (!pageCache.has(key)) {
        const { payload } = await readJson(`${LEAD_CASES_DATA_PREFIX}cases/${slug}/${pageNum}.json`);
        pageCache.set(key, payload);
      }
      return pageCache.get(key);
    },
    async caseFile(id) {
      const prefix = (await sha256Hex(id)).slice(0, 2);
      const { payload } = await readJson(`${LEAD_CASES_DATA_PREFIX}case/${prefix}.json`);
      if (payload?.schema !== LEAD_CASE_GROUP_SCHEMA || !payload.cases) return null;
      if (!Object.hasOwn(payload.cases, id)) throw Object.assign(new Error(`no case ${id}`), { status: 404 });
      return payload.cases[id];
    },
  };
}

function parsePageParam(searchParams) {
  const raw = String(searchParams.get("page") || "").trim();
  if (!/^\d+$/.test(raw)) return 1;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > LEADS_LIMITS.casePageMaximum) return 1;
  return parsed;
}

async function readLeadCasesPage(document, slug, page, readDataPlane, warn) {
  if (typeof readDataPlane !== "function") return { status: "unavailable" };
  try {
    const provider = leadCasesProvider(document, createPagesLeadCasesStore(readDataPlane));
    const result = await executeLeadCases(provider, { lead: slug, page });
    if (!result.available) return { status: "unavailable", result };
    const leadCount = document.leads[slug].count;
    if (result.case_count !== leadCount && !DAILY_LEAD_CASE_SLUGS.includes(slug)) {
      warn(`Lead ${slug}: case file count (${result.case_count}) disagrees with lead count (${leadCount}); withholding list while refreshing.`);
      return { status: "refreshing" };
    }
    if (result.availability === "not_found") {
      return { status: "out_of_range", pages: result.pages || 1, count: result.case_count };
    }
    if (result.availability !== "complete") return { status: "unavailable", result };
    return { status: "available", result };
  } catch {
    return { status: "unavailable" };
  }
}

async function handleLeadCasesCsv(request, document, slug, { readDataPlane, warn }) {
  const unavailableResponse = (message, status = 503) => new Response(`${message}\n`, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...(status === 503 ? { "Retry-After": "60" } : {}),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
  if (typeof readDataPlane !== "function") {
    return unavailableResponse("The records behind this count are not published as a list yet.", 404);
  }
  const provider = leadCasesProvider(document, createPagesLeadCasesStore(readDataPlane));
  let first;
  try {
    first = await executeLeadCases(provider, { lead: slug, page: 1 });
  } catch {
    return unavailableResponse("The case list could not be read. Please try again.", 503);
  }
  if (first.availability === "unavailable") {
    return unavailableResponse("The case list could not be read. Please try again.", 503);
  }
  if (!first.available) {
    return unavailableResponse("The records behind this count are not published as a list yet.", 404);
  }
  const leadCount = document.leads[slug].count;
  if (first.case_count !== leadCount && !DAILY_LEAD_CASE_SLUGS.includes(slug)) {
    warn(`Lead ${slug}: case file count (${first.case_count}) disagrees with lead count (${leadCount}); withholding CSV while refreshing.`);
    return unavailableResponse("The list is being refreshed.", 503);
  }
  const allCases = [...(first.cases || [])];
  for (let page = 2; page <= first.pages; page += 1) {
    let next;
    try {
      next = await executeLeadCases(provider, { lead: slug, page });
    } catch {
      return unavailableResponse("The case list could not be read. Please try again.", 503);
    }
    if (next.availability !== "complete" || !next.available || (next.case_count !== leadCount && !DAILY_LEAD_CASE_SLUGS.includes(slug))) {
      return unavailableResponse("The list is being refreshed.", 503);
    }
    allCases.push(...(next.cases || []));
  }
  const csv = renderLeadCasesCsv(allCases);
  return new Response(request.method === "HEAD" ? null : csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${slug}-cases.csv"`,
      "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function readJsonFile(reader, path) {
  try {
    const answer = await reader(path);
    if (!answer) return { ok: false, status: 503, text: null, data: null };
    if (answer.status === 404) return { ok: false, status: 404, text: null, data: null };
    if (!answer.ok) return { ok: false, status: answer.status, text: null, data: null };
    const text = await answer.text();
    return { ok: true, status: 200, text, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 503, text: null, data: null };
  }
}

/** Answers /leads/<slug>, /leads/<slug>@YYYY-MM-DD (plus ?as_of= redirect), and /leads/<slug>/cases.csv. */
export async function handleLeadPage(request, route, { read, readDataPlane = null, readChanges = null, notFound, warn = console.warn, env = null }) {
  const url = new URL(request.url);
  const slug = String(route.slug || "");
  const slugValid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
  const asOfParam = url.searchParams.get("as_of");

  if (route.at !== undefined && route.at !== null) {
    if (!slugValid) return notFound();
    const requestedDay = parseCivilDay(route.at);
    if (!requestedDay) {
      return new Response("Invalid date in address. Use YYYY-MM-DD.", {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (route.slash) {
      return Response.redirect(new URL(`/leads/${slug}@${requestedDay}`, url.origin).toString(), 301);
    }
    const dataPlane = readDataPlane || read;
    const historyRes = await readJsonFile(dataPlane, `/${LEAD_HISTORY_PATH}`);
    if (!historyRes.ok) {
      return new Response("Historical records could not be read. Please try again.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
      });
    }
    const resolved = resolveLeadHistoryDay(historyRes.data, requestedDay);
    if (resolved.status === "before_first") return notFound();
    if (resolved.status !== "ok") {
      return new Response("Historical records could not be read. Please try again.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
      });
    }
    const [datedRes, latestObjRes] = await Promise.all([
      readJsonFile(dataPlane, `/${LEAD_HISTORY_OBJECTS_PREFIX}${resolved.row.lead_file}`),
      resolved.latest_row.lead_file === resolved.row.lead_file
        ? Promise.resolve(null)
        : readJsonFile(dataPlane, `/${LEAD_HISTORY_OBJECTS_PREFIX}${resolved.latest_row.lead_file}`),
    ]);
    if (!datedRes.ok || datedRes.data?.schema !== "cityscroll.leads.v1" || typeof datedRes.data?.leads !== "object") {
      return new Response("Historical records could not be read. Please try again.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
      });
    }
    if (!Object.hasOwn(datedRes.data.leads, slug)) return notFound();
    let latestDoc = latestObjRes?.ok ? latestObjRes.data : (resolved.latest_row.lead_file === resolved.row.lead_file ? datedRes.data : null);
    if (!latestDoc) {
      const committed = await readJsonFile(read, LEADS_PAGE_DATA_PATH);
      if (committed.ok) latestDoc = committed.data;
    }
    const datedDetail = projectLeadDetail(datedRes.data, slug);
    if (route.card) {
      const svg = renderLeadCardSvg(datedRes.data, slug, { resolvedDay: resolved.resolved_day });
      if (!svg) return notFound();
      return new Response(request.method === "HEAD" ? null : svg, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": DATED_PAGE_CACHE_CONTROL,
          "X-Robots-Tag": "noindex",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const latestDetail = latestDoc && Object.hasOwn(latestDoc.leads || {}, slug)
      ? projectLeadDetail(latestDoc, slug)
      : datedDetail;
    const dated = buildDatedBandModel({
      requestedDay: resolved.requested_day,
      resolvedDay: resolved.resolved_day,
      exact: resolved.exact,
      latestDay: resolved.latest_row.day,
      latestTitle: latestDetail.title,
      plainHref: `/leads/${slug}`,
      countThen: datedDetail.count,
      countNow: latestDetail.count,
      outOfThen: datedDetail.out_of,
      outOfNow: latestDetail.out_of,
    });
    const html = renderLeadDetailPage(datedRes.data, slug, {
      inputSha256: await sha256Hex(datedRes.text),
      dated,
      env,
    });
    if (!html) return notFound();
    return new Response(request.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": DATED_PAGE_CACHE_CONTROL,
        "X-Robots-Tag": "noindex",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (asOfParam !== null) {
    const validDay = parseCivilDay(asOfParam);
    if (!validDay) {
      return new Response("Invalid as_of date. Use YYYY-MM-DD.", {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (!slugValid) return notFound();
    const targetPath = route.card ? `/leads/${slug}@${validDay}/card.svg` : `/leads/${slug}@${validDay}`;
    return Response.redirect(new URL(targetPath, url.origin).toString(), 301);
  }

  const currentRes = await readJsonFile(read, LEADS_PAGE_DATA_PATH);
  if (!currentRes.ok || currentRes.data?.schema !== "cityscroll.leads.v1" || typeof currentRes.data?.leads !== "object") {
    return new Response("This page could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  if (!slugValid || !Object.hasOwn(currentRes.data.leads, slug)) {
    return route.kind === "lead-cases-csv"
      ? new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } })
      : notFound();
  }
  if (route.kind === "lead-cases-csv") {
    return handleLeadCasesCsv(request, currentRes.data, slug, { readDataPlane, warn });
  }
  if (route.card) {
    const svg = renderLeadCardSvg(currentRes.data, slug);
    if (!svg) return notFound();
    return new Response(request.method === "HEAD" ? null : svg, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (route.slash) {
    url.pathname = `/leads/${slug}`;
    return Response.redirect(url.toString(), 301);
  }
  let changes = null;
  if (typeof readChanges === "function") {
    const changesRes = await readJsonFile(readChanges, `/${LEAD_CHANGES_PATH}`);
    if (changesRes.ok) changes = changesRes.data;
  }
  const page = parsePageParam(url.searchParams);
  const cases = await readLeadCasesPage(currentRes.data, slug, page, readDataPlane, warn);
  const html = renderLeadDetailPage(currentRes.data, slug, { inputSha256: await sha256Hex(currentRes.text), changes, cases, env });
  if (!html) return notFound();
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60, stale-while-revalidate=300", "X-Content-Type-Options": "nosniff" },
  });
}
