// Dated case page handler for /case/<id>@YYYY-MM-DD (and /case/<id>?as_of=YYYY-MM-DD).
//
// Reads data/leads/history.json and the day's immutable object snapshot under
// data/objects/<sha256> from the published data plane, and renders the case
// with a top band showing what was read on that day versus the newest read,
// marked noindex with a canonical link to the plain /case/<id> address.

import {
  DATED_PAGE_CACHE_CONTROL,
  LEAD_HISTORY_OBJECTS_PREFIX,
  LEAD_HISTORY_PATH,
  buildDatedBandModel,
  isSha256Hex,
  parseCivilDay,
  resolveLeadHistoryDay,
} from "../capabilities/lead_history.mjs";
import { LEAD_LABEL_MEANINGS, LEAD_CASE_GROUP_SCHEMA, projectLeadDetail } from "../capabilities/leads.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import { renderLeadCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";
import { LEADS_PAGE_PATH } from "./leads_page.mjs";

const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const SAFE_CASE_ID = /^(?:crol-\d+|pin-[A-Z0-9]+|bbl-\d{10}|po-[A-Z0-9]+)(?:--(?:crol-\d+|pin-[A-Z0-9]+|bbl-\d{10}|po-[A-Z0-9]+))?$/;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const dayHtml = (civilDay) => `<time datetime="${esc(civilDay)}">${esc(FORMAT_DAY.format(new Date(`${civilDay}T00:00:00Z`)))}</time>`;

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-body)}
.case-doc{max-width:960px;margin:auto;padding:0 28px 72px}
.case-doc h1,.case-doc h2,.case-doc h3{font-family:var(--font-display);letter-spacing:-.01em;line-height:1.18;margin:0;overflow-wrap:anywhere}
.case-doc p{margin:0}
.case-doc a{color:var(--color-action);text-underline-offset:3px}
.case-doc a:hover{color:var(--color-action-hover)}
.dated-band{margin-top:20px;padding:14px 18px;border:1px solid var(--cs-action-tint-border);border-left:4px solid var(--color-brand);border-radius:10px;background:var(--cs-action-tint);font-size:.95rem;color:var(--ink)}
.dated-band p+p{margin-top:6px}
.dated-band-change{color:var(--ink-soft)}
.case-crumb{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:20px;font:500 .875rem/1.4 var(--ui);color:var(--muted)}
.case-crumb a{color:var(--ink-soft);text-decoration:none}
.case-crumb a:hover{color:var(--color-action);text-decoration:underline}
.case-header{padding:16px 0 8px}
.case-header h1{font-size:clamp(1.65rem,3.8vw,2.35rem);letter-spacing:-.02em;line-height:1.14}
.case-badge{display:inline-block;margin-bottom:10px;font:600 .78rem/1.4 var(--ui);border-radius:5px;padding:3px 9px;border:1px solid var(--rule-strong);background:var(--paper-2);color:var(--ink)}
.case-card{margin-top:22px;background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:18px 20px}
.case-card h2{font-size:1.2rem;margin-bottom:12px}
.case-table-wrap{overflow-x:auto}
.case-table{width:100%;border-collapse:collapse;font-size:.94rem}
.case-table th,.case-table td{padding:9px 12px;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top}
.case-table thead th{font:600 .85rem/1.35 var(--ui);color:var(--ink-soft);background:var(--paper)}
.case-table tr.diff td{background:#fdf6e3}
.case-list{margin:10px 0 0;padding-left:20px;color:var(--ink-soft)}
.case-list li{margin-top:6px}
.case-doc .cite-reproduce{margin-top:28px}
.case-doc .node-footer{margin-top:48px}
@media(max-width:720px){.case-doc{padding:0 18px 56px}.case-card{padding:14px 16px}}
`;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function renderStatement(statement, sides) {
  const fields = sides?.[0]?.fields || [];
  const values = new Map(fields.map((field) => [field.name, field.value]));
  return String(statement || "").replace(/\{([a-z][a-z0-9_]*)\}/g, (match, name) => (
    values.has(name) ? String(values.get(name)) : match
  ));
}

function renderDatedBandHtml(band) {
  return `<aside class="dated-band" aria-label="Historical snapshot" data-dated-band data-requested-day="${esc(band.requested_day)}" data-resolved-day="${esc(band.resolved_day)}" data-latest-day="${esc(band.latest_day)}">
<p>As read on ${dayHtml(band.resolved_day)}. The newest read is ${dayHtml(band.latest_day)}: <a href="${esc(band.plain_href)}">${esc(band.latest_title)}</a>.</p>
${band.nearest_note ? `<p data-dated-nearest>${esc(band.nearest_note)}</p>` : ""}
${band.change_line ? `<p class="dated-band-change" data-dated-change>${esc(band.change_line)}</p>` : ""}
</aside>`;
}

function renderSidesTable(item) {
  const sides = Array.isArray(item.sides) ? item.sides : [];
  if (!sides.length) return "";
  const differs = new Set(Array.isArray(item.differs) ? item.differs : []);
  const fieldOrder = [];
  const labels = new Map();
  for (const side of sides) {
    for (const field of side.fields || []) {
      if (!labels.has(field.name)) {
        fieldOrder.push(field.name);
        labels.set(field.name, field.label || field.name);
      }
    }
  }
  const headers = sides.map((side) => `<th>${esc(side.source || "Record")}${side.read_on ? `<br><small>Read ${dayHtml(side.read_on)}</small>` : ""}</th>`).join("");
  const rows = fieldOrder.map((name) => {
    const cells = sides.map((side) => {
      const match = (side.fields || []).find((field) => field.name === name);
      return `<td>${match ? esc(match.value) : "—"}</td>`;
    }).join("");
    return `<tr${differs.has(name) ? ' class="diff"' : ""}><th scope="row">${esc(labels.get(name))}</th>${cells}</tr>`;
  }).join("\n");
  const sourceCells = sides.map((side) => (
    side.record_url
      ? `<td>${officialSourceLink({ href: side.record_url, label: side.source || "Official record", escape: esc, newTabLabel: "(opens in new tab)" })}</td>`
      : "<td>—</td>"
  )).join("");
  return `<section class="case-card" aria-labelledby="records-heading">
<h2 id="records-heading">What each record says</h2>
<div class="case-table-wrap">
<table class="case-table">
<thead><tr><th scope="col">Field</th>${headers}</tr></thead>
<tbody>
${rows}
<tr><th scope="row">Official record</th>${sourceCells}</tr>
</tbody>
</table>
</div>
</section>`;
}

/** Render a dated case page from a historical case snapshot and top band model. */
export function renderDatedCasePage(item, { band, leadTitle = "", inputSha256 = "" }) {
  const heading = renderStatement(item.statement, item.sides) || item.id;
  const plainPath = `/case/${item.id}`;
  const canonicalUrl = `https://cityscroll.org${plainPath}`;
  const datedUrl = `${canonicalUrl}@${band.resolved_day}`;
  const labelNote = LEAD_LABEL_MEANINGS[item.label] || "";
  const citeSources = (item.sources || []).map((src) => ({
    publisher: src.publisher,
    record: src.source,
    address: src.url,
    date_read: src.read_on,
  }));
  const citeRow = renderLeadCiteOrReproduce({
    title: heading,
    plainUrl: canonicalUrl,
    datedUrl,
    readDate: band.resolved_day,
    sources: citeSources,
    downloadStem: item.id,
    headingId: "case-cite-heading",
  });
  const timelineHtml = Array.isArray(item.timeline) && item.timeline.length
    ? `<section class="case-card" aria-labelledby="timeline-heading">
<h2 id="timeline-heading">In order</h2>
<ol class="case-list">
${item.timeline.map((step) => `<li>${dayHtml(step.date)} — ${esc(step.event)} (${esc(step.source)})</li>`).join("\n")}
</ol>
</section>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(heading)} · As read on ${esc(band.read_date_label)} · CityScroll</title>
<meta name="description" content="${esc(heading)}">
<meta name="robots" content="noindex">
<link rel="canonical" href="${esc(canonicalUrl)}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${STYLE}</style>${inputSha256 ? `\n<meta name="input-sha256" content="${esc(inputSha256)}">` : ""}
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="case-doc">
<main id="main" tabindex="-1" data-case-page="${esc(item.id)}" data-dated-address="1">
${renderDatedBandHtml(band)}
<nav class="case-crumb" aria-label="Breadcrumb">
<a href="${LEADS_PAGE_PATH}">Leads</a><span aria-hidden="true">›</span><a href="/leads/${esc(item.lead)}@${esc(band.resolved_day)}">${esc(leadTitle || item.lead)}</a><span aria-hidden="true">›</span><span aria-current="page">${esc(item.id)}</span>
</nav>
<header class="case-header">
<span class="case-badge">${esc(item.label)}</span>
<h1>${esc(heading)}</h1>
${labelNote ? `<p style="margin-top:8px;color:var(--ink-soft)">${esc(labelNote)}</p>` : ""}
</header>
${renderSidesTable(item)}
${timelineHtml}
<section class="case-card" aria-labelledby="ordinary-heading">
<h2 id="ordinary-heading">The ordinary explanation</h2>
<p>${esc(item.ordinary_explanation)}</p>
</section>
<section class="case-card" aria-labelledby="settle-heading">
<h2 id="settle-heading">What would settle it</h2>
<p>${esc(item.would_settle_it)}</p>
</section>
${citeRow}
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>
<script type="module" src="/cite_or_reproduce_client.mjs"></script>
</body></html>
`;
}

async function readJsonFrom(read, path) {
  const response = await read(path);
  if (!response) return { ok: false, status: 503, data: null, text: null };
  if (response.status === 404) return { ok: false, status: 404, data: null, text: null };
  if (!response.ok) return { ok: false, status: response.status, data: null, text: null };
  try {
    const text = await response.text();
    return { ok: true, status: 200, data: JSON.parse(text), text };
  } catch {
    return { ok: false, status: 503, data: null, text: null };
  }
}

async function readCaseFromHistoryRow(readDataPlane, row, caseId) {
  const bucket = (await sha256Hex(caseId)).slice(0, 2);
  // Prefer content-addressed case objects when indexed on the history row.
  const directDigest = row?.cases?.[caseId] || row?.case_groups?.[bucket] || null;
  if (isSha256Hex(directDigest)) {
    const obj = await readJsonFrom(readDataPlane, `/${LEAD_HISTORY_OBJECTS_PREFIX}${directDigest}`);
    if (obj.ok) {
      if (obj.data?.schema === LEAD_CASE_GROUP_SCHEMA && obj.data.cases) {
        return obj.data.cases[caseId] || null;
      }
      if (obj.data?.id === caseId) return obj.data;
    }
  }
  // Fallback: read the case group bucket from the data plane.
  const fallback = await readJsonFrom(readDataPlane, `/data/leads/case/${bucket}.json`);
  if (fallback.ok && fallback.data?.schema === LEAD_CASE_GROUP_SCHEMA && fallback.data.cases) {
    return fallback.data.cases[caseId] || null;
  }
  return null;
}

/** Handle /case/<id>@YYYY-MM-DD and /case/<id>?as_of=YYYY-MM-DD redirects. */
export async function handleDatedCasePage(request, route, { readDataPlane, notFound }) {
  const url = new URL(request.url);
  if (!SAFE_CASE_ID.test(route.id || "")) {
    return route.at !== null ? new Response("Invalid case identifier.", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }) : notFound();
  }
  // Redirect /case/<id>?as_of=YYYY-MM-DD -> /case/<id>@YYYY-MM-DD
  if (route.at === null) {
    const asOfRaw = url.searchParams.get("as_of");
    if (asOfRaw !== null) {
      const validDay = parseCivilDay(asOfRaw);
      if (!validDay) {
        return new Response("Invalid as_of date. Use YYYY-MM-DD.", {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      const target = new URL(`/case/${route.id}@${validDay}`, url.origin);
      return Response.redirect(target.toString(), 301);
    }
    return notFound();
  }
  const requestedDay = parseCivilDay(route.at);
  if (!requestedDay) {
    return new Response("Invalid date in address. Use YYYY-MM-DD.", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  if (route.slash) {
    return Response.redirect(new URL(`/case/${route.id}@${requestedDay}`, url.origin).toString(), 301);
  }
  const historyRes = await readJsonFrom(readDataPlane, `/${LEAD_HISTORY_PATH}`);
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
  const [datedCase, latestCase, datedLeadRes, latestLeadRes] = await Promise.all([
    readCaseFromHistoryRow(readDataPlane, resolved.row, route.id),
    readCaseFromHistoryRow(readDataPlane, resolved.latest_row, route.id),
    readJsonFrom(readDataPlane, `/${LEAD_HISTORY_OBJECTS_PREFIX}${resolved.row.lead_file}`),
    readJsonFrom(readDataPlane, `/${LEAD_HISTORY_OBJECTS_PREFIX}${resolved.latest_row.lead_file}`),
  ]);
  if (!datedCase) return notFound();
  if (datedCase.label !== "accepted" && datedCase.label !== "candidate") return notFound();
  let datedLead = null;
  let latestLead = null;
  try {
    if (datedLeadRes.ok) datedLead = projectLeadDetail(datedLeadRes.data, datedCase.lead);
    if (latestLeadRes.ok) latestLead = projectLeadDetail(latestLeadRes.data, datedCase.lead);
  } catch {
    datedLead = null;
  }
  const latestHeading = latestCase ? renderStatement(latestCase.statement, latestCase.sides) : (latestLead?.title || datedCase.id);
  const band = buildDatedBandModel({
    requestedDay: resolved.requested_day,
    resolvedDay: resolved.resolved_day,
    exact: resolved.exact,
    latestDay: resolved.latest_row.day,
    latestTitle: latestHeading,
    plainHref: `/case/${route.id}`,
    countThen: datedLead?.count ?? null,
    countNow: latestLead?.count ?? null,
    outOfThen: datedLead?.out_of ?? null,
    outOfNow: latestLead?.out_of ?? null,
    changeSummary: datedLead && latestLead ? "" : (latestCase ? "Case remains in the newest read." : "Case is no longer listed in the newest read."),
  });
  const html = renderDatedCasePage(datedCase, {
    band,
    leadTitle: datedLead?.title || datedCase.lead,
    inputSha256: await sha256Hex(JSON.stringify(datedCase)),
  });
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
