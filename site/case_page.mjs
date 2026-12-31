// Side-by-side reader for one published case at /case/<id>.
//
// Reads the case from the published 256-bucket data-plane files
// (data/leads/case/<sha256(id)[:2]>.json, schema cityscroll.lead_case_group.v1)
// through executeLeadCases and leadCasesProvider in capabilities/leads.mjs.
// Every difference mark comes from the published differs list; this module
// computes no figures or verdicts of its own.

import {
  executeLeadCases,
  leadCasesProvider,
  projectLeadDetail,
} from "../capabilities/leads.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import { ADD_TO_THREAD_STYLE, renderAddToThreadControl } from "./add_to_thread.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";
import { LEADS_PAGE_DATA_PATH, LEADS_PAGE_PATH, leadShare } from "./leads_page.mjs";
import { createPagesLeadCasesStore } from "./lead_page.mjs";

const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });
const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const LABEL_TITLES = Object.freeze({
  accepted: "Accepted",
  candidate: "Candidate",
  contradicted: "Contradicted",
  shared_name: "Shared name",
});

const BOROUGH_NAMES = Object.freeze({
  "1": "Manhattan",
  "2": "Bronx",
  "3": "Brooklyn",
  "4": "Queens",
  "5": "Staten Island",
  MN: "Manhattan",
  BX: "Bronx",
  BK: "Brooklyn",
  QN: "Queens",
  SI: "Staten Island",
});

export const ABSENCE_CAVEAT = "A record may exist under another name or in a file not read.";
export const CANDIDATE_NAME_CAUTION = "Two people or companies can share a name.";
export const NAME_MATCH_EXPLANATIONS = Object.freeze({
  accepted: "Accepted: the two records share an identifier",
  candidate: "Possible match: the same name on two lists, not confirmed",
});

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const number = (value) => FORMAT_NUMBER.format(value);

function isCivilDay(value) {
  if (typeof value !== "string" || value.length !== 10 || value[4] !== "-" || value[7] !== "-") return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

const day = (civilDay) => (isCivilDay(civilDay)
  ? `<time datetime="${esc(civilDay)}">${esc(FORMAT_DAY.format(new Date(`${civilDay}T00:00:00Z`)))}</time>`
  : esc(civilDay || "—"));

/** Match /case/<id> or /case/<id>/, or null for any other path. */
export function caseRoute(pathname) {
  const value = String(pathname || "");
  const match = /^\/case\/([^/]+?)(\/)?$/.exec(value);
  if (!match) return null;
  return { id: match[1], slash: Boolean(match[2]) };
}

export const casePageUrl = (id) => `https://cityscroll.org/case/${id}`;

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-body)}
.case-doc{max-width:1080px;margin:auto;padding:0 28px 72px}
.case-doc h1,.case-doc h2,.case-doc h3{font-family:var(--font-display);letter-spacing:-.01em;line-height:1.18;margin:0;overflow-wrap:anywhere}
.case-doc p{margin:0}
.case-doc a{color:var(--color-action);text-underline-offset:3px}
.case-doc a:hover{color:var(--color-action-hover)}
.case-crumb{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:24px;font:500 .875rem/1.4 var(--ui);color:var(--muted)}
.case-crumb a{color:var(--ink-soft);text-decoration:none}
.case-crumb a:hover{color:var(--color-action);text-decoration:underline}
.case-crumb-sep{color:var(--muted)}
.case-header{padding:16px 0 8px}
.case-meta{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.case-badge{display:inline-block;font:600 .75rem/1.4 var(--ui);letter-spacing:.03em;border-radius:5px;padding:2px 8px;border:1px solid var(--rule-strong);background:var(--paper);white-space:nowrap}
.case-badge-accepted{color:var(--color-brand);background:var(--cs-action-tint);border-color:var(--cs-action-tint-border)}
.case-badge-candidate{color:#7c5200;background:#fdf6e3;border-color:#e4c87a}
.case-kind-pill{display:inline-block;font:600 .75rem/1.4 var(--ui);letter-spacing:.03em;border-radius:5px;padding:2px 8px;background:var(--paper-2);border:1px solid var(--rule);color:var(--ink-soft)}
.case-header h1{font-size:clamp(1.65rem,3.8vw,2.4rem);letter-spacing:-.02em;line-height:1.14}
${ADD_TO_THREAD_STYLE}
.case-place-bar{margin-top:16px;padding:14px 18px;background:var(--card);border:1px solid var(--rule);border-left:4px solid var(--color-brand);border-radius:10px;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px 18px}
.case-place-ids{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:baseline;font:.92rem/1.45 var(--ui);color:var(--ink-soft)}
.case-place-ids b{color:var(--ink);font-weight:600}
.case-place-link{font:600 .9rem/1.4 var(--ui);white-space:nowrap}
.case-section{margin-top:28px}
.case-section h2{font-size:1.3rem}
.case-card{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:20px 22px}
.case-sides{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;margin-top:14px}
.case-sides-single{grid-template-columns:minmax(0,1fr)}
.case-side{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:18px 20px;display:flex;flex-direction:column;min-width:0}
.case-side-head{padding-bottom:12px;border-bottom:1px solid var(--rule)}
.case-side-kind{font:700 .72rem/1.3 var(--ui);letter-spacing:.08em;text-transform:uppercase;color:var(--color-brand)}
.case-side-head h3{font-size:1.12rem;margin-top:4px}
.case-side-pub{margin-top:4px!important;font-size:.86rem;color:var(--muted)}
.case-side-link{margin-top:8px!important;font-size:.88rem}
.case-fields{margin:12px 0 0;padding:0}
.case-field{padding:9px 10px;border-top:1px solid var(--rule);border-radius:6px}
.case-field:first-child{border-top:0}
.case-field dt{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;font:600 .8rem/1.35 var(--ui);color:var(--muted)}
.case-field dd{margin:4px 0 0;font-size:.95rem;color:var(--ink);overflow-wrap:anywhere}
.case-field-diff{background:#fdf6e3;border-left:3px solid #9a5b00;padding-left:10px}
.case-field-diff dt{color:#6e3f00}
.case-diff-mark{display:inline-block;font:700 .7rem/1.35 var(--ui);letter-spacing:.04em;text-transform:uppercase;color:#6e3f00;background:#f7e4b2;border:1px solid #c9922c;border-radius:4px;padding:1px 6px}
.case-absence-side{background:var(--paper);border-style:dashed;border-color:var(--rule-strong)}
.case-searched-list{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:12px}
.case-searched-entry{padding:12px 14px;background:var(--card);border:1px solid var(--rule);border-radius:8px}
.case-searched-title{font-weight:600;color:var(--ink)}
.case-searched-statement{margin-top:4px!important;font-size:.94rem;color:var(--ink)}
.case-searched-meta{margin-top:4px!important;font-size:.82rem;color:var(--muted)}
.case-absence-caveat{margin-top:14px!important;padding-top:12px;border-top:1px solid var(--rule);font-size:.88rem;color:var(--ink-soft)}
.case-name-banner{margin-top:14px;padding:12px 16px;background:var(--card);border:1px solid var(--rule);border-left:4px solid var(--color-brand);border-radius:10px;font-size:.95rem;color:var(--ink)}
.case-name-banner-candidate{background:#fdf6e3;border-color:#e4c87a;border-left-color:#9a5b00;color:#5a3400}
.case-name-banner p+p{margin-top:6px!important}
.case-limit-rule{margin-top:12px;padding:12px 16px;border-left:3px solid var(--color-brand);background:var(--paper);border-radius:0 8px 8px 0;color:var(--ink)}
.case-limit-cite{margin-top:8px!important;font-size:.88rem;color:var(--muted)}
.case-limit-strip{list-style:none;margin:16px 0 0;padding:0;display:grid;gap:10px}
.case-limit-row{padding:10px 12px;background:var(--paper);border:1px solid var(--rule);border-radius:8px}
.case-limit-row-current{background:#fdf6e3;border-color:#c9922c;border-left:4px solid #9a5b00}
.case-limit-row-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:6px 12px;font-size:.92rem}
.case-limit-track{height:10px;margin-top:8px;background:var(--paper-2);border-radius:5px;overflow:hidden}
.case-limit-fill{display:block;height:100%;min-width:4px;background:var(--color-action);border-radius:5px}
.case-limit-row-current .case-limit-fill{background:#9a5b00}
.case-limit-table-wrap{margin-top:16px;max-width:100%;overflow-x:auto;border:1px solid var(--rule);border-radius:8px;background:var(--paper)}
.case-limit-table{width:100%;border-collapse:collapse;font-size:.9rem}
.case-limit-table th,.case-limit-table td{text-align:left;padding:9px 12px;border-top:1px solid var(--rule)}
.case-limit-table thead th{border-top:0;background:var(--paper-2);font:600 .75rem/1.3 var(--ui);letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
.case-limit-table .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.case-timeline{list-style:none;margin:16px 0 0;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;position:relative}
.case-tl-item{padding:12px 14px;background:var(--paper);border:1px solid var(--rule);border-top:3px solid var(--color-action);border-radius:8px;min-width:0}
.case-tl-out-of-order{background:#fdf6e3;border-color:#c9922c;border-top-color:#9a5b00}
.case-tl-date{font:700 .88rem/1.3 var(--ui);color:var(--ink);display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.case-tl-event{margin-top:6px!important;font-size:.92rem;color:var(--ink-soft)}
.case-tl-source{margin-top:6px!important;font-size:.8rem;color:var(--muted)}
.case-prose{margin-top:10px!important;font-size:.98rem;color:var(--ink-soft)}
.case-lead-box{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px 16px;margin-top:10px}
.case-lead-box a{font-weight:600}
.case-lead-count{font-size:.92rem;color:var(--muted)}
.case-also-list{margin:12px 0 0;padding-left:20px}
.case-also-list li{margin-top:6px}
.case-sources{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:10px}
.case-sources li{padding:12px 14px;background:var(--paper);border:1px solid var(--rule);border-radius:10px;font-size:.92rem;color:var(--ink-soft)}
.case-source-pub{display:block;margin-top:3px;font-size:.84rem;color:var(--muted)}
.case-doc .cite-reproduce{margin-top:32px}
.case-doc .node-footer{margin-top:48px}
@media(max-width:699.98px){
.case-doc{padding:0 18px 56px}
.case-card,.case-side{padding:16px 16px}
.case-sides{grid-template-columns:1fr}
.case-timeline{grid-template-columns:1fr}
}
`;

function isNonEmptyText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeSearchedEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const source = isNonEmptyText(entry.source) ? entry.source.trim() : "";
  const rawCount = entry.count_searched ?? entry.records_read ?? entry.count;
  const countSearched = Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : null;
  const searchedFor = isNonEmptyText(entry.searched_for) ? entry.searched_for.trim() : "";
  const statement = isNonEmptyText(entry.statement) ? entry.statement.trim() : "";
  if (!source || countSearched === null || (!searchedFor && !statement)) return null;
  return {
    source,
    publisher: isNonEmptyText(entry.publisher) ? entry.publisher.trim() : "",
    read_on: isCivilDay(entry.read_on) ? entry.read_on : null,
    url: isNonEmptyText(entry.url) ? entry.url.trim() : "",
    count_searched: countSearched,
    searched_for: searchedFor,
    statement: statement || `Nothing matched among ${number(countSearched)} records read for ${searchedFor}.`,
  };
}

/** True only when `searched` is a non-empty list of valid searched-record statements. */
export function validSearchedEntries(searched) {
  if (!Array.isArray(searched) || searched.length === 0) return null;
  const normalized = [];
  for (const entry of searched) {
    const clean = normalizeSearchedEntry(entry);
    if (!clean) return null;
    normalized.push(clean);
  }
  return normalized;
}

/** Ordered union of field definitions across all sides so every side prints fields in the same order. */
function alignedFieldList(sides) {
  const seen = new Map();
  for (const side of sides) {
    for (const field of side.fields || []) {
      if (!seen.has(field.name)) seen.set(field.name, field.label || field.name);
    }
  }
  return [...seen.entries()].map(([name, label]) => ({ name, label }));
}

function formatFieldValue(value) {
  if (value === undefined || value === null || value === "") return "—";
  if (isCivilDay(value)) return day(value);
  return esc(String(value));
}

function extractLotIdentifiers(item) {
  let bbl = null;
  let address = null;
  let borough = null;
  const idMatch = /(?:^|--)bbl-(\d{10})(?:$|--)/.exec(String(item.id || ""));
  if (idMatch) bbl = idMatch[1];
  for (const side of item.sides || []) {
    for (const field of side.fields || []) {
      if (!bbl && field.name === "bbl" && /^\d{10}$/.test(String(field.value || ""))) {
        bbl = String(field.value);
      }
      if (!address && field.name === "address" && isNonEmptyText(field.value)) {
        address = field.value.trim();
      }
      if (!borough && field.name === "borough" && isNonEmptyText(field.value)) {
        borough = BOROUGH_NAMES[field.value.trim()] || field.value.trim();
      }
    }
  }
  if (!bbl) return null;
  const boroCode = bbl[0];
  const block = Number(bbl.slice(1, 6));
  const lot = Number(bbl.slice(6, 10));
  return {
    bbl,
    borough: borough || BOROUGH_NAMES[boroCode] || `Borough ${boroCode}`,
    block,
    lot,
    address,
    href: `/parcels/${bbl}/`,
  };
}

function placeHeaderHtml(item) {
  const lot = extractLotIdentifiers(item);
  if (!lot) return "";
  const parts = [
    lot.address ? `<span><b>${esc(lot.address)}</b></span>` : "",
    `<span>${esc(lot.borough)} · Block <b>${esc(String(lot.block))}</b>, Lot <b>${esc(String(lot.lot))}</b></span>`,
    `<span>BBL <b data-case-bbl="${esc(lot.bbl)}">${esc(lot.bbl)}</b></span>`,
  ].filter(Boolean).join("\n");
  return `<div class="case-place-bar" data-case-place-header>
<div class="case-place-ids">
${parts}
</div>
<a class="case-place-link" href="${esc(lot.href)}" data-case-parcel-link>Open lot ${esc(lot.bbl)} page →</a>
</div>`;
}

function renderSideArticle(side, index, orderedFields, differsSet) {
  const byName = new Map((side.fields || []).map((field) => [field.name, field]));
  const official = side.record_url
    ? officialSourceLink({
      href: side.record_url,
      label: "Open official record",
      escape: esc,
      newTabLabel: "(opens in new tab)",
    })
    : "";
  const fieldList = orderedFields || (side.fields || []).map((f) => ({ name: f.name, label: f.label || f.name }));
  const rows = fieldList.map(({ name, label }) => {
    const entry = byName.get(name);
    const isDiff = differsSet.has(name);
    const mark = isDiff ? ` <span class="case-diff-mark" data-differs-mark="${esc(name)}">differs</span>` : "";
    const shownLabel = entry?.label || label;
    const shownValue = entry ? formatFieldValue(entry.value) : "—";
    return `<div class="case-field${isDiff ? " case-field-diff" : ""}" data-field-name="${esc(name)}" data-differs="${isDiff ? "true" : "false"}"><dt><span>${esc(shownLabel)}</span>${mark}</dt><dd>${shownValue}</dd></div>`;
  }).join("\n");
  return `<article class="case-side" data-case-side="${index}">
<header class="case-side-head">
<p class="case-side-kind">${esc(side.record_kind || "Record")}</p>
<h3>${esc(side.source || "Published record")}</h3>
<p class="case-side-pub">${esc(side.publisher || "")}${side.read_on ? ` · Read ${day(side.read_on)}` : ""}</p>
${official ? `<p class="case-side-link">${official}</p>` : ""}
</header>
<dl class="case-fields">
${rows}
</dl>
</article>`;
}

function renderSearchedTile(entry, index) {
  const sourceLink = entry.url
    ? officialSourceLink({ href: entry.url, label: "Official source", escape: esc, newTabLabel: "(opens in new tab)" })
    : "";
  return `<article class="case-side case-absence-side" data-case-searched-tile="${index}">
<header class="case-side-head">
<p class="case-side-kind">Searched · none found</p>
<h3>${esc(entry.source)}</h3>
<p class="case-side-pub">${esc(entry.publisher || "Published register")}${entry.read_on ? ` · Read ${day(entry.read_on)}` : ""}</p>
${sourceLink ? `<p class="case-side-link">${sourceLink}</p>` : ""}
</header>
<p class="case-searched-statement" data-searched-statement>${esc(entry.statement)}</p>
<p class="case-searched-meta">Records searched: <b data-searched-count="${esc(entry.count_searched)}">${esc(number(entry.count_searched))}</b>${entry.searched_for ? ` · Looked for: ${esc(entry.searched_for)}` : ""}</p>
<p class="case-absence-caveat">${esc(ABSENCE_CAVEAT)}</p>
</article>`;
}

function placeRecordsSectionHtml(item) {
  const sides = Array.isArray(item.sides) ? item.sides : [];
  const differsSet = new Set(Array.isArray(item.differs) ? item.differs : []);
  const searched = validSearchedEntries(item.searched) || [];
  const sideTiles = sides.map((side, index) => renderSideArticle(side, index, null, differsSet));
  const searchedTiles = searched.map((entry, index) => renderSearchedTile(entry, index));
  const totalTiles = sideTiles.length + searchedTiles.length;
  const gridClass = totalTiles <= 1 ? "case-sides case-sides-single" : "case-sides";
  return `<section class="case-section" id="records" aria-labelledby="records-heading" data-case-records data-case-place-grid>
<h2 id="records-heading">What each record system says about this lot</h2>
<div class="${gridClass}" data-case-sides="${totalTiles}">
${[...sideTiles, ...searchedTiles].join("\n")}
</div>
</section>`;
}

function absenceRecordsSectionHtml(item, searchedEntries) {
  const sides = Array.isArray(item.sides) ? item.sides : [];
  const differsSet = new Set(Array.isArray(item.differs) ? item.differs : []);
  const sideArticles = sides.map((side, index) => renderSideArticle(side, index, null, differsSet)).join("\n");
  const searchedItems = searchedEntries.map((entry, index) => {
    const link = entry.url
      ? ` · ${officialSourceLink({ href: entry.url, label: "Source", escape: esc, newTabLabel: "(opens in new tab)" })}`
      : "";
    return `<li class="case-searched-entry" data-case-searched-entry="${index}">
<p class="case-searched-title">${esc(entry.source)}</p>
<p class="case-searched-statement" data-searched-statement>${esc(entry.statement)}</p>
<p class="case-searched-meta">Records searched: <b data-searched-count="${esc(entry.count_searched)}">${esc(number(entry.count_searched))}</b>${entry.searched_for ? ` · Looked for: ${esc(entry.searched_for)}` : ""}${entry.read_on ? ` · Read ${day(entry.read_on)}` : ""}${link}</p>
</li>`;
  }).join("\n");
  const absencePanel = `<article class="case-side case-absence-side" data-case-absence-panel>
<header class="case-side-head">
<p class="case-side-kind">Searched · none found</p>
<h3>What was searched</h3>
<p class="case-side-pub">Plain count of the records checked and what was looked for.</p>
</header>
<ul class="case-searched-list">
${searchedItems}
</ul>
<p class="case-absence-caveat" data-case-absence-caveat>${esc(ABSENCE_CAVEAT)}</p>
</article>`;
  return `<section class="case-section" id="records" aria-labelledby="records-heading" data-case-records>
<h2 id="records-heading">What exists and what was searched</h2>
<div class="case-sides" data-case-sides="${sides.length + 1}">
${sideArticles}
${absencePanel}
</div>
</section>`;
}

function sidesSectionHtml(item) {
  const sides = Array.isArray(item.sides) ? item.sides : [];
  const differsSet = new Set(Array.isArray(item.differs) ? item.differs : []);
  const orderedFields = alignedFieldList(sides);
  const columns = sides.map((side, index) => renderSideArticle(side, index, orderedFields, differsSet)).join("\n");
  const gridClass = sides.length <= 1 ? "case-sides case-sides-single" : "case-sides";
  return `<section class="case-section" id="records" aria-labelledby="records-heading" data-case-records>
<h2 id="records-heading">What each record says</h2>
<div class="${gridClass}" data-case-sides="${sides.length}">
${columns}
</div>
</section>`;
}

/** Insertion sort for short timeline arrays to keep date order deterministic without mutating input. */
function orderedTimeline(events) {
  const result = [];
  for (const event of Array.isArray(events) ? events : []) {
    const key = String(event?.date || "");
    let at = result.length;
    while (at > 0 && String(result[at - 1]?.date || "") > key) at -= 1;
    result.splice(at, 0, event);
  }
  return result;
}

function outOfOrderDates(item) {
  if (item.mismatch_kind !== "Dates out of order") return new Set();
  const differsSet = new Set(Array.isArray(item.differs) ? item.differs : []);
  const dates = new Set();
  const firstSide = Array.isArray(item.sides) ? item.sides[0] : null;
  for (const field of firstSide?.fields || []) {
    if (differsSet.has(field.name) && isCivilDay(field.value)) {
      dates.add(field.value);
    }
  }
  return dates;
}

function timelineSectionHtml(item) {
  const events = orderedTimeline(item.timeline);
  if (!events.length) return "";
  const flaggedDates = outOfOrderDates(item);
  const items = events.map((event) => {
    const isFlagged = flaggedDates.has(event.date);
    const mark = isFlagged ? ` <span class="case-diff-mark" data-out-of-order-mark>out of order</span>` : "";
    return `<li class="case-tl-item${isFlagged ? " case-tl-out-of-order" : ""}" data-timeline-date="${esc(event.date || "")}" data-out-of-order="${isFlagged ? "true" : "false"}">
<div class="case-tl-date">${day(event.date)}${mark}</div>
<p class="case-tl-event">${esc(event.event || "")}</p>
${event.source ? `<p class="case-tl-source">${esc(event.source)}</p>` : ""}
</li>`;
  }).join("\n");
  return `<section class="case-section case-card" id="timeline" aria-labelledby="timeline-heading" data-case-timeline>
<h2 id="timeline-heading">In order</h2>
<ol class="case-timeline">
${items}
</ol>
</section>`;
}

function sourcesSectionHtml(item) {
  const list = Array.isArray(item.sources) && item.sources.length
    ? item.sources
    : (item.sides || []).map((side) => ({
      source: side.source,
      publisher: side.publisher,
      url: side.record_url,
      read_on: side.read_on,
    }));
  if (!list.length) return "";
  const items = list.map((src) => {
    const link = src.url
      ? officialSourceLink({ href: src.url, label: src.source || src.url, escape: esc, newTabLabel: "(opens in new tab)" })
      : esc(src.source || "");
    return `<li>${link}<span class="case-source-pub">${esc(src.publisher || "")}${src.read_on ? ` · Read ${day(src.read_on)}` : ""}</span></li>`;
  }).join("\n");
  return `<section class="case-section case-card" id="sources" aria-labelledby="sources-heading" data-case-sources>
<h2 id="sources-heading">Sources</h2>
<ul class="case-sources">
${items}
</ul>
</section>`;
}

function leadContextSectionHtml(item, lead) {
  const also = Array.isArray(item.also) ? item.also : [];
  const primary = lead
    ? `<div class="case-lead-box"><a href="/leads/${esc(lead.slug)}">${esc(lead.title)}</a><span class="case-lead-count"><b data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</b> out of <b>${esc(number(lead.out_of))}</b> ${esc(lead.out_of_label)}</span></div>`
    : `<div class="case-lead-box"><a href="/leads/${esc(item.lead)}">${esc(item.lead)}</a></div>`;
  const alsoHtml = also.length
    ? `<ul class="case-also-list">${also.map((other) => `<li><a href="/leads/${esc(other.lead)}">${esc(other.lead)}</a>: ${esc(other.statement || "")}</li>`).join("\n")}</ul>`
    : "";
  return `<section class="case-section case-card" id="lead" aria-labelledby="lead-heading" data-case-lead>
<h2 id="lead-heading">The lead this case belongs to</h2>
${primary}
${alsoHtml}
</section>`;
}

function nameMatchBannerHtml(item, layoutKind) {
  const isCandidate = item.label === "candidate";
  const isNameLayout = layoutKind === "Same name on both sides";
  if (!isCandidate && !isNameLayout) return "";
  const explanation = isNameLayout ? NAME_MATCH_EXPLANATIONS[item.label] : "";
  const caution = isCandidate ? CANDIDATE_NAME_CAUTION : "";
  return `<div class="case-name-banner${isCandidate ? " case-name-banner-candidate" : ""}" data-case-name-banner>
${explanation ? `<p data-case-name-label><b>${esc(explanation)}</b></p>` : ""}
${caution ? `<p data-case-candidate-caution>${esc(caution)}</p>` : ""}
</div>`;
}

function limitDistributionSectionHtml(item, leadDetail) {
  const buckets = Array.isArray(leadDetail?.parts) && leadDetail.parts.length
    ? leadDetail.parts
    : Array.isArray(item.limit_buckets)
      ? item.limit_buckets
      : [];
  const rule = leadDetail?.rule || item.rule || null;
  if (!buckets.length && !rule) return "";

  let currentBucketLabel = null;
  for (const field of item.sides?.[0]?.fields || []) {
    if (field.name === "limit_bucket" && isNonEmptyText(field.value)) {
      currentBucketLabel = field.value.trim();
      break;
    }
  }
  const hasExplicitMatch = currentBucketLabel
    && buckets.some((part) => part.label.toLowerCase() === currentBucketLabel.toLowerCase());
  const activeIndex = hasExplicitMatch
    ? buckets.findIndex((part) => part.label.toLowerCase() === currentBucketLabel.toLowerCase())
    : Math.max(0, buckets.findIndex((part) => part.tone === "accent"));

  const total = buckets.reduce((sum, part) => sum + Number(part.value || 0), 0);
  const maxVal = buckets.reduce((best, part) => Math.max(best, Number(part.value || 0)), 1);

  const ruleHtml = rule
    ? `<blockquote class="case-limit-rule" data-case-limit-rule><p>${esc(rule.text)}</p></blockquote>
<p class="case-limit-cite">Rule: ${rule.url ? officialSourceLink({ href: rule.url, label: rule.citation, escape: esc, newTabLabel: "(opens in new tab)" }) : esc(rule.citation)}</p>`
    : "";

  const stripRows = buckets.map((part, idx) => {
    const val = Number(part.value || 0);
    const pct = maxVal > 0 ? Math.max(2, Math.round((100 * val) / maxVal)) : 0;
    const isCurrent = idx === activeIndex;
    const marker = isCurrent ? ` <span class="case-diff-mark" data-limit-this-record>this record</span>` : "";
    return `<li class="case-limit-row${isCurrent ? " case-limit-row-current" : ""}" data-limit-bucket="${esc(part.label)}" data-limit-strip-count="${esc(val)}" data-limit-current="${isCurrent ? "true" : "false"}">
<div class="case-limit-row-head"><span><b>${esc(part.label)}</b>${marker}</span><span><b>${esc(number(val))}</b>${total > 0 ? ` (${esc(leadShare(val, total))})` : ""}</span></div>
<div class="case-limit-track" aria-hidden="true"><span class="case-limit-fill" style="width:${pct}%"></span></div>
</li>`;
  }).join("\n");

  const tableRows = buckets.map((part, idx) => {
    const val = Number(part.value || 0);
    const isCurrent = idx === activeIndex;
    const marker = isCurrent ? ` <span class="case-diff-mark">this record</span>` : "";
    return `<tr data-limit-table-row="${idx}" data-limit-current="${isCurrent ? "true" : "false"}"><th scope="row">${esc(part.label)}${marker}</th><td class="num" data-limit-table-count="${esc(val)}">${esc(number(val))}</td><td class="num">${esc(total > 0 ? leadShare(val, total) : "—")}</td></tr>`;
  }).join("\n");

  const stripAndTable = buckets.length
    ? `<ol class="case-limit-strip" data-case-limit-strip>
${stripRows}
</ol>
<div class="case-limit-table-wrap">
<table class="case-limit-table" data-case-limit-table>
<caption>Records counted around the limit</caption>
<thead><tr><th scope="col">Amount band</th><th scope="col" class="num">Records</th><th scope="col" class="num">Share</th></tr></thead>
<tbody>
${tableRows}
</tbody>
<tfoot><tr><th scope="row">Total counted</th><td class="num">${esc(number(total))}</td><td class="num">100%</td></tr></tfoot>
</table>
</div>`
    : "";

  return `<section class="case-section case-card" id="limit-distribution" aria-labelledby="limit-heading" data-case-limit-section>
<h2 id="limit-heading">Around the limit</h2>
${ruleHtml}
${stripAndTable}
</section>`;
}

/**
 * Render one published case page from the executeLeadCases result.
 * Refuses (returns null) if a 'Missing where expected' case has no valid
 * `searched` list, or if a case carries a withheld label (`shared_name` or
 * `contradicted`).
 */
export function renderCasePage(result, { inputSha256 = "", leadDetail = null, env = null, externalBridge = null } = {}) {
  const item = result?.case;
  if (!item) return null;
  if (item.label === "shared_name" || item.label === "contradicted") return null;
  const lead = result.lead || null;
  const layoutKind = item.mismatch_kind || lead?.mismatch_kind || "Case";

  let recordsSection;
  let placeHeader = "";
  let extraSection = "";
  if (layoutKind === "Missing where expected") {
    const searchedEntries = validSearchedEntries(item.searched);
    if (!searchedEntries) return null;
    placeHeader = placeHeaderHtml(item);
    recordsSection = absenceRecordsSectionHtml(item, searchedEntries);
  } else if (layoutKind === "Same place, two stories") {
    placeHeader = placeHeaderHtml(item);
    recordsSection = placeRecordsSectionHtml(item);
  } else if (layoutKind === "Bunched at a limit") {
    recordsSection = sidesSectionHtml(item);
    extraSection = limitDistributionSectionHtml(item, leadDetail);
  } else {
    recordsSection = sidesSectionHtml(item);
  }
  const nameBanner = nameMatchBannerHtml(item, layoutKind);

  const canonicalUrl = casePageUrl(item.id);
  const labelTitle = LABEL_TITLES[item.label] || item.label || "";
  const recordKinds = [...new Set((item.sides || []).map((side) => side.record_kind).filter(Boolean))];
  const readDays = [...new Set((item.sides || []).map((side) => side.read_on).filter(isCivilDay))].sort();
  const sourceSummary = [...new Set((item.sources || item.sides || []).map((entry) => entry.source).filter(Boolean))].join("; ");
  const citeRow = renderCiteOrReproduce({
    name: item.statement,
    source: { name: sourceSummary || "CityScroll", href: item.sources?.[0]?.url || item.sides?.[0]?.record_url || "" },
    retrievedDate: readDays.at(-1) || null,
    url: canonicalUrl,
    headingId: "case-cite-heading",
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(item.statement)} · Case · CityScroll</title>
<meta name="description" content="${esc(item.statement)}">
<link rel="canonical" href="${esc(canonicalUrl)}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${STYLE}</style>${inputSha256 ? `\n<meta name="input-sha256" content="${esc(inputSha256)}">` : ""}
<meta property="og:type" content="article"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${esc(item.statement)}">
<meta property="og:description" content="${esc(item.statement)}">
<meta property="og:url" content="${esc(canonicalUrl)}">
<meta property="og:image" content="https://cityscroll.org/assets/brand/cityscroll-social-card.png">
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="case-doc">
<main id="main" tabindex="-1" data-case-page="${esc(item.id)}" data-case-layout="${esc(layoutKind)}" data-case-label="${esc(item.label || "")}">
<nav class="case-crumb" aria-label="Breadcrumb">
<a href="${LEADS_PAGE_PATH}">Leads</a><span class="case-crumb-sep" aria-hidden="true">›</span><a href="/leads/${esc(item.lead)}">${esc(lead?.title || item.lead)}</a><span class="case-crumb-sep" aria-hidden="true">›</span><span>One case</span>
</nav>
<header class="case-header">
<div class="case-meta">
${labelTitle ? `<span class="case-badge case-badge-${esc(item.label)}">${esc(labelTitle)}</span>` : ""}
<span class="case-kind-pill">${esc(layoutKind)}</span>
${recordKinds.map((kind) => `<span class="case-kind-pill">${esc(kind)}</span>`).join(" ")}
</div>
<h1>${esc(item.statement)}</h1>
${nameBanner}
${placeHeader}
${renderAddToThreadControl({ address: canonicalUrl, env, externalBridge })}
</header>
${recordsSection}
${extraSection}
${timelineSectionHtml(item)}
${item.ordinary_explanation ? `<section class="case-section case-card" id="ordinary-explanation" aria-labelledby="ordinary-heading"><h2 id="ordinary-heading">The ordinary explanation</h2><p class="case-prose">${esc(item.ordinary_explanation)}</p></section>` : ""}
${item.would_settle_it ? `<section class="case-section case-card" id="would-settle-it" aria-labelledby="settle-heading"><h2 id="settle-heading">What would settle it</h2><p class="case-prose">${esc(item.would_settle_it)}</p></section>` : ""}
${leadContextSectionHtml(item, lead)}
${sourcesSectionHtml(item)}
${citeRow}
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>
<script type="module" src="/cite_or_reproduce_client.mjs"></script>
<script type="module" src="/add_to_thread_client.mjs"></script>
</body></html>
`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Answers /case/<id>. Reads the 256-bucket group file from the data plane. */
export async function handleCasePage(request, route, { read, readDataPlane, notFound, env = null }) {
  const url = new URL(request.url);
  let text = null;
  let document = null;
  try {
    const answer = await read(LEADS_PAGE_DATA_PATH);
    if (answer?.ok) {
      text = await answer.text();
      document = JSON.parse(text);
    }
  } catch {
    document = null;
  }
  if (!document || document.schema !== "cityscroll.leads.v1" || typeof document.leads !== "object") {
    return new Response("This page could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  if (typeof readDataPlane !== "function") {
    return notFound();
  }
  let result;
  try {
    const provider = leadCasesProvider(document, createPagesLeadCasesStore(readDataPlane));
    result = await executeLeadCases(provider, { id: route.id });
  } catch (error) {
    if (error instanceof TypeError) return notFound();
    return new Response("This page could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  if (result.availability === "unavailable") {
    return new Response("This page could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  if (result.availability === "not_found" || !result.case) {
    return notFound();
  }
  if (route.slash) {
    url.pathname = `/case/${route.id}`;
    return Response.redirect(url.toString(), 301);
  }
  let leadDetail = null;
  try {
    if (result.case.lead && Object.hasOwn(document.leads, result.case.lead)) {
      leadDetail = projectLeadDetail(document, result.case.lead);
    }
  } catch {
    leadDetail = null;
  }
  const html = renderCasePage(result, { inputSha256: await sha256Hex(text), leadDetail, env });
  if (!html) {
    return new Response("This case is incomplete and cannot be rendered.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60, stale-while-revalidate=300", "X-Content-Type-Options": "nosniff" },
  });
}
