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
} from "../capabilities/leads.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";
import { LEADS_PAGE_DATA_PATH, LEADS_PAGE_PATH } from "./leads_page.mjs";
import { createPagesLeadCasesStore } from "./lead_page.mjs";

const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });
const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const LABEL_TITLES = Object.freeze({
  accepted: "Accepted",
  candidate: "Candidate",
  contradicted: "Contradicted",
  shared_name: "Shared name",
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

function sidesSectionHtml(item) {
  const sides = Array.isArray(item.sides) ? item.sides : [];
  const differsSet = new Set(Array.isArray(item.differs) ? item.differs : []);
  const orderedFields = alignedFieldList(sides);
  const columns = sides.map((side, index) => {
    const byName = new Map((side.fields || []).map((field) => [field.name, field]));
    const official = side.record_url
      ? officialSourceLink({
        href: side.record_url,
        label: `Open official record`,
        escape: esc,
        newTabLabel: "(opens in new tab)",
      })
      : "";
    const rows = orderedFields.map(({ name, label }) => {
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
  }).join("\n");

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

/** Render one published case page from the executeLeadCases result. */
export function renderCasePage(result, { inputSha256 = "" } = {}) {
  const item = result?.case;
  if (!item) return null;
  const lead = result.lead || null;
  const canonicalUrl = casePageUrl(item.id);
  const labelTitle = LABEL_TITLES[item.label] || item.label || "";
  const layoutKind = item.mismatch_kind || lead?.mismatch_kind || "Case";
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
</header>
${sidesSectionHtml(item)}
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
</body></html>
`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Answers /case/<id>. Reads the 256-bucket group file from the data plane. */
export async function handleCasePage(request, route, { read, readDataPlane, notFound }) {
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
  const html = renderCasePage(result, { inputSha256: await sha256Hex(text) });
  if (!html) return notFound();
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60, stale-while-revalidate=300", "X-Content-Type-Options": "nosniff" },
  });
}
