// The page for one City capital project, and the search over all of them.
//
// Both are made on request from the published histories: the page from the one
// record at the project's own data address, the search and the sitemap from the
// published list of names. The same view answers the public lookup, so a page
// and an assistant give the same figures. The pages run no script.

import { readingDay } from "../capabilities/reading_day.mjs";
import {
  budgetSentences,
  capitalAgencyName,
  capitalProjectIndex,
  capitalProjectPath,
  capitalProjectSlug,
  capitalProjectUrl,
  capitalProjectView,
  completionText,
  exactDollars,
  findCapitalProjects,
  reportName,
} from "../capabilities/capital_projects.mjs";

const DATA_PATH = "/data/capital-project-history/";
const PAGE_SIZE = 25;
const QUERY_MAX = 120;
const WORKS_OPEN = 2;

const clean = (value, max = QUERY_MAX) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const count = (value) => Number(value).toLocaleString("en-US");

/** What a capital project address asks for, or null when it is another page. */
export function capitalProjectRoute(pathname) {
  const match = /^\/capital-projects(\/(?:([^/]+)(\/(.*))?)?)?$/.exec(String(pathname || ""));
  if (!match) return null;
  const [, slash, segment, trailing, file = ""] = match;
  if (!segment) return { kind: "search", slash: Boolean(slash) };
  if (segment === "sitemap.xml" && !trailing) return { kind: "sitemap" };
  let id = "";
  try { id = decodeURIComponent(segment); } catch { /* not a project number */ }
  return { kind: "project", id, segment, slash: Boolean(trailing), file };
}

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.6 var(--font-body)}
.skip{position:absolute;left:-999px}.skip:focus{left:12px;top:12px;background:var(--card);padding:8px 12px;border:1px solid var(--rule-strong);border-radius:6px}
.capital{max-width:780px;margin:auto;padding:28px 22px 72px}
.capital h1,.capital h2{font-family:var(--font-nameplate);overflow-wrap:anywhere}
.capital h1{font-size:clamp(2rem,6.5vw,3.1rem);line-height:1.05;margin:.35em 0}
.capital h2{font-size:clamp(1.35rem,4vw,1.7rem);line-height:1.2;margin:1.5em 0 .4em}
.capital h3{font-size:1.05rem;line-height:1.35;margin:1.3em 0 .4em}
.capital a{color:var(--oxblood)}
.capital-answer{font-size:1.18rem;line-height:1.55;color:var(--ink-soft);max-width:34em;margin:.6em 0 1.1em}
.capital-small{font:14px/1.5 var(--ui);color:var(--muted);overflow-wrap:anywhere}
.capital-table{border-collapse:collapse;width:100%;background:var(--card);font:15px/1.45 var(--font-body)}
.capital-table th,.capital-table td{text-align:left;vertical-align:top;padding:11px 12px;border-bottom:1px solid var(--rule)}
.capital-table thead th{border-bottom:2px solid var(--oxblood);font-size:13.5px}
.capital-table tbody th{font-weight:400}
.capital-table .num{text-align:right;font-variant-numeric:tabular-nums}
.capital-search{display:flex;flex-wrap:wrap;gap:10px;align-items:end;margin:1.2em 0}
.capital-search label{flex:1 1 280px;font:600 14px/1.5 var(--ui)}
.capital-search input{display:block;width:100%;box-sizing:border-box;margin-top:4px;min-height:44px;padding:8px 12px;font:16px/1.4 var(--font-body);color:var(--ink);background:var(--card);border:1px solid var(--rule-strong);border-radius:6px}
.capital-search button{min-height:44px;padding:8px 20px;font:600 15px/1.4 var(--ui);color:var(--paper);background:var(--oxblood);border:0;border-radius:6px;cursor:pointer}
.capital-list{list-style:none;padding:0;margin:1em 0}
.capital-list li{padding:14px 0;border-top:1px solid var(--rule)}
.capital-list a{font-weight:600;overflow-wrap:anywhere}
.capital-list span{display:block}
.capital-foot{margin-top:3em;padding-top:1.2em;border-top:1px solid var(--rule);font:14px/1.6 var(--ui);color:var(--muted)}
@media(max-width:480px){.capital-table th,.capital-table td{padding:10px 8px}}
`;

function page({ title, description, url, head = "", main }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · CityScroll</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(url)}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/brand.css"><link rel="stylesheet" href="/civic-documents.css">
<style>${STYLE}</style>${head}
<meta property="og:type" content="article"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="https://cityscroll.org/assets/brand/cityscroll-social-card.png">
</head>
<body><a class="skip" href="#main">Skip to content</a>
<header class="document-mast"><div class="document-mast-inner"><a class="document-brand brand-lockup home" href="/" aria-label="CityScroll home"><span>CityScroll</span></a><nav class="document-nav" aria-label="Primary"><a href="/now/">Now</a> <a href="/near-you/">Near you</a> <a href="/following/">Following</a> <a href="/browse/">Browse</a></nav></div></header>
<div class="capital">
<main id="main" tabindex="-1">
${main}
</main>
<footer class="capital-foot">CityScroll is an unofficial reading aid. <a href="/guide/">Guide</a> · <a class="ask-with-ai-link" href="/use-with-ai/">Ask with AI</a> · <a href="/about.html">About the data</a> · <a href="/api.html">API and feeds</a></footer>
</div>
</body></html>
`;
}

function table(head, rows, label) {
  const cell = (value, index) => (index === 0
    ? `<th scope="row">${esc(value)}</th>`
    : `<td${/^-?\$/.test(value) ? ' class="num"' : ""}>${esc(value)}</td>`);
  return `<table class="capital-table" aria-label="${esc(label)}">
<thead><tr>${head.map((name) => `<th scope="col"${name === "Total budget" ? ' class="num"' : ""}>${esc(name)}</th>`).join("")}</tr></thead>
<tbody>
${rows.map((row) => `<tr>${row.map(cell).join("")}</tr>`).join("\n")}
</tbody></table>`;
}

function workSection(work, view) {
  const own = view.work_count > 1 ? `<h3>${esc(work.name)} (project ${esc(work.project_id)})</h3>\n` : "";
  const others = work.other_budgets.length
    ? `\n<p>The City pays for project ${esc(work.project_id)}, ${esc(work.name)}, from ${count(work.other_budget_count + 1)} budgets. This page is one of them. The ${work.other_budget_count === 1 ? "other is" : "others are"}:</p>
<ul>
${work.other_budgets.map((row) => `<li><a href="${esc(capitalProjectPath(row.slug))}">${esc(row.name)}</a> (${esc(row.fms_id)}): ${exactDollars(row.total_budget_usd)} in ${reportName(row.period)}</li>`).join("\n")}${work.other_budget_count > work.other_budgets.length ? `\n<li>${count(work.other_budget_count - work.other_budgets.length)} more</li>` : ""}
</ul>`
    : "";
  return `${own}${table(["City report", "Completion date"], work.completion.map((row) => [row.label, completionText(row)]), `Completion dates for project ${work.project_id}`)}${others}`;
}

/** The page for one project, from its published record. */
export function renderCapitalProjectPage(view, { inputSha256 = "", buildCommit = "" } = {}) {
  const { lead, peak } = budgetSentences(view);
  const several = view.agencies.length > 1;
  const agencies = { 2: "Two", 3: "Three" }[view.agencies.length] || "Several";
  const rows = view.budgets.map((row) => [row.label, ...(several ? [capitalAgencyName(row.managing_agency)] : []), exactDollars(row.total_budget_usd)]);
  const works = view.works.map((work) => workSection(work, view));
  const facts = [
    `Managed by ${view.managing_agency_name}${view.borough ? ` in ${view.borough === "Citywide" ? "all boroughs" : view.borough === "Bronx" ? "the Bronx" : view.borough}` : ""}.`,
    view.budget_name && view.budget_name !== view.name ? `In the City's budget it is called "${view.budget_name}".` : "",
    view.first_listed ? `First listed by the City in ${reportName(view.first_listed.period)}, at ${exactDollars(view.first_listed.total_budget_usd)}.` : "",
    view.in_latest_report ? "" : `The City's ${reportName(view.latest_report)} report no longer lists it.`,
  ].filter(Boolean).join(" ");
  const description = `${lead}${peak ? ` ${peak}` : ""}`;
  const provenance = `${inputSha256 ? `\n<meta name="input-sha256" content="${inputSha256}">` : ""}${buildCommit ? `\n<meta name="build-commit" content="${buildCommit}">` : ""}`;
  return page({
    title: `${view.name} (${view.fms_id})`,
    description,
    url: view.url,
    head: `${provenance}\n<link rel="alternate" type="application/json" href="${esc(view.record.url)}">`,
    main: `<p class="node-kicker"><a href="/capital-projects/">Capital project</a></p>
<h1>${esc(view.name)}</h1>
<p class="capital-answer"><strong>${esc(lead)}</strong>${peak ? ` ${esc(peak)}` : ""}</p>
${view.agencies_overlap ? `<p>${agencies} agencies each report a budget under this number. The amounts are separate. The sentence above is about the budget of ${esc(view.managing_agency_name)}.</p>\n` : ""}${table(["City report", ...(several ? ["Agency"] : []), "Total budget"], rows, "Total budget in each City report")}
<p>Project ${esc(view.fms_id)}. <a href="${esc(view.source.url)}">See the City's records</a> · <a href="${esc(capitalProjectPath(view.slug))}budgets.csv" download="cityscroll-${esc(view.slug)}.csv">Download</a></p>
<p>${esc(facts)}</p>${works.length ? `
<h2>When the work is due</h2>
${works.slice(0, WORKS_OPEN).join("\n")}${works.length > WORKS_OPEN ? `
<details><summary>${count(works.length - WORKS_OPEN)} more projects</summary>
${works.slice(WORKS_OPEN).join("\n")}
</details>` : ""}` : `
<p>The City gives no completion date for this project.</p>`}
<p class="capital-small">A total budget is what the City plans to spend, not what it has paid. Source: ${esc(view.source.name)}, ${esc(view.source.publisher)}, read ${readingDay(view.read_at)}.</p>`,
  });
}

const csv = (value) => (/[",\r\n]/.test(String(value ?? "")) ? `"${String(value).replaceAll('"', '""')}"` : String(value ?? ""));

/** Every report as the City published it, newest first. */
export function capitalProjectCsv(document) {
  return [["City report", "Agency", "Total budget", "Spent so far", "Figures as of"], ...[...document.budgets].reverse()
    .map((row) => [reportName(row.period), capitalAgencyName(row.managing_agency), row.total_budget_usd, row.spent_usd, row.financial_date])]
    .map((row) => `${row.map(csv).join(",")}\r\n`).join("");
}

function searchHref(query, at) {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (at > 1) params.set("page", String(at));
  const search = params.toString();
  return `/capital-projects/${search ? `?${search}` : ""}`;
}

function resultItem(row, index) {
  const { lead } = budgetSentences({
    in_latest_report: true,
    change: {
      first_period: row.first_period, first_budget_usd: row.first_budget_usd, latest_period: row.latest_period, latest_budget_usd: row.latest_budget_usd,
      highest_period: row.latest_period, highest_budget_usd: row.latest_budget_usd,
      change_usd: row.first_period === row.latest_period ? null : row.latest_budget_usd - row.first_budget_usd,
    },
  });
  const gone = row.latest_period === index.latest_report ? "" : ` Last listed in ${reportName(row.latest_period)}.`;
  const place = [row.fms_id, capitalAgencyName(row.managing_agency), row.borough].filter(Boolean).join(" · ");
  const other = row.budget_name && row.budget_name !== row.name ? `<span class="capital-small">${esc(row.budget_name)}</span>` : "";
  return `<li><a href="${esc(capitalProjectPath(row.slug))}">${esc(row.name)}</a>${other}<span class="capital-small">${esc(place)}</span> <span>${esc(lead.replace("The budget is ", ""))}${esc(gone)}</span></li>`;
}

/** The search over every project. With nothing typed it lists the largest budgets first. */
export function renderCapitalProjectSearch(index, { query = "", pageNumber = 1 } = {}) {
  const rows = query ? findCapitalProjects(index, query).rows : index.rows;
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const at = Math.min(Math.max(1, Math.trunc(Number(pageNumber)) || 1), pages);
  const shown = rows.slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE);
  const total = `${count(rows.length)} ${rows.length === 1 ? "project" : "projects"}`;
  const status = !rows.length ? `No capital project matches "${query}". Try fewer words, or the project's number.`
    : query ? `${total} for "${query}"` : `${total}, largest budget first`;
  const turn = [
    at > 1 ? `<a rel="prev" href="${esc(searchHref(query, at - 1))}">Previous</a>` : "",
    `Page ${count(at)} of ${count(pages)}`,
    at < pages ? `<a rel="next" href="${esc(searchHref(query, at + 1))}">Next</a>` : "",
  ].filter(Boolean).join(" · ");
  return page({
    title: query ? `Capital projects matching "${query}"` : "City capital projects: budgets and completion dates",
    description: `Look up any of ${count(index.rows.length)} New York City capital projects and see each budget and completion date the City has reported since ${reportName(index.first_report)}.`,
    url: `https://cityscroll.org${query ? "/capital-projects/" : searchHref("", at)}`,
    head: query ? '\n<meta name="robots" content="noindex,follow">' : "",
    main: `<p class="node-kicker">Capital projects</p>
<h1>What is the City building, and what does it cost?</h1>
<p class="capital-answer">Look up a street, park, library or sewer project to see every budget and completion date the City has reported since ${reportName(index.first_report)}.</p>
<form class="capital-search" action="/capital-projects/" method="get" role="search">
<label for="capital-q">Project name or number<input id="capital-q" name="q" type="search" maxlength="${QUERY_MAX}" value="${esc(query)}" autocomplete="off"></label>
<button type="submit">Search</button>
</form>
<p role="status">${esc(status)}</p>${shown.length ? `
<ul class="capital-list">
${shown.map((row) => resultItem(row, index)).join("\n")}
</ul>
${pages > 1 ? `<nav aria-label="Pages of results">${turn}</nav>` : ""}` : ""}
<p class="capital-small">Source: <a href="${esc(index.source.url)}">${esc(index.source.name)}</a>, ${esc(index.source.publisher)}. Newest report ${reportName(index.latest_report)}, read ${readingDay(index.read_at)}.</p>`,
  });
}

export function renderCapitalProjectSitemap(index) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${index.rows.map((row) => `  <url><loc>${capitalProjectUrl(row.slug)}</loc></url>`).join("\n")}
</urlset>
`;
}

// ── Answering an address ─────────────────────────────────────────────────

const HTML = "text/html; charset=utf-8";
const HELD = "public, max-age=300";
let held = null;

async function readIndex(read) {
  const response = await read(`${DATA_PATH}names.json`);
  if (!response?.ok) return null;
  const etag = response.headers.get("etag");
  if (held && etag && held.etag === etag) {
    await response.body?.cancel();
    return held.index;
  }
  const index = capitalProjectIndex(await response.json());
  held = { etag, index };
  return index;
}

function unread() {
  return new Response("This page could not be read. Please try again.", {
    status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "60" },
  });
}

/**
 * Answers a capital project address. `read(path)` fetches one published file
 * from CityScroll's store and `buildCommit()` names the deployed build. A
 * number the store does not hold is `notFound()`; a store that does not answer
 * is a 503, so a project is never called missing because a read failed.
 */
export async function handleCapitalProjectPage(request, route, { read, buildCommit, notFound }) {
  const url = new URL(request.url);
  const send = (body, type = HTML) => new Response(request.method === "HEAD" ? null : body, {
    status: 200, headers: { "Content-Type": type, "Cache-Control": HELD, "X-Content-Type-Options": "nosniff" },
  });
  if (route.kind === "search" && !route.slash) return Response.redirect(`${url.origin}/capital-projects/${url.search}`, 301);
  if (route.kind !== "project") {
    const index = await readIndex(read).catch(() => null);
    if (!index) return unread();
    if (route.kind === "sitemap") return send(renderCapitalProjectSitemap(index), "application/xml; charset=utf-8");
    return send(renderCapitalProjectSearch(index, { query: clean(url.searchParams.get("q")), pageNumber: url.searchParams.get("page") || 1 }));
  }
  const slug = capitalProjectSlug(route.id);
  if (!slug || slug.length > 60 || !["", "budgets.csv"].includes(route.file)) return notFound();
  const path = `${DATA_PATH}${slug}.json`;
  const response = await read(path);
  // The store says which project it does not hold; any other miss is a store that is not ready.
  if (response?.status === 404) return (await response.json().catch(() => null))?.error === "project_not_found" ? notFound() : unread();
  if (!response?.ok) return unread();
  if (route.segment !== slug || !route.slash) return Response.redirect(`${url.origin}${capitalProjectPath(slug)}${route.file}`, 301);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let document;
  try { document = JSON.parse(new TextDecoder().decode(bytes)); } catch { return unread(); }
  if (route.file) return send(capitalProjectCsv(document), "text/csv; charset=utf-8");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const inputSha256 = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const view = capitalProjectView(document, { record: { url: `https://api.cityscroll.org${path}`, sha256: inputSha256 } });
  return send(renderCapitalProjectPage(view, { inputSha256, buildCommit: await buildCommit() }));
}
