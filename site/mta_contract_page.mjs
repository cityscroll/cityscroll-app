// MTA contracts since 2018: the search, one contract or yearly record, and one
// company's yearly spending.
//
// All are made on request from the published list, the same view the public
// lookup answers with, so a page and an assistant give the same figures. The
// pages run no script.

import {
  MTA_ENTRY_KINDS,
  countOf,
  countsText,
  dollars,
  entryLead,
  findMtaCompanies,
  findMtaEntries,
  mtaCompanyAt,
  mtaCompanyKey,
  mtaCompanyPath,
  mtaCompanySlug,
  mtaContractIndex,
  mtaContractsUnder,
  mtaEntryAt,
  mtaEntryId,
  mtaEntryPath,
  mtaEntryUrl,
  mtaEntryView,
  publishedDate,
  readOn,
} from "../capabilities/mta_contracts.mjs";

const DATA_PATH = "/data/mta-yearly-contracts/";
const HOME = "/mta-contracts/";
const PAGE_SIZE = 25;
const QUERY_MAX = 120;
const COMPANIES_SHOWN = 5;

const clean = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, QUERY_MAX);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

/** What an MTA contract address asks for, or null when it is another page. */
export function mtaContractRoute(pathname) {
  const match = /^\/mta-contracts(\/(?:([^/]+)(?:(\/)(?:([^/]+)(\/)?)?)?)?)?$/.exec(String(pathname || ""));
  if (!match) return null;
  const [, slash, segment, trailing, file = "", fileSlash] = match;
  if (!segment) return { kind: "search", slash: Boolean(slash) };
  if (segment === "sitemap.xml" && !trailing) return { kind: "sitemap" };
  const decoded = (text) => { try { return decodeURIComponent(text); } catch { return ""; } };
  if (segment === "companies") return { kind: "company", name: decoded(file), segment: file, slash: Boolean(fileSlash) };
  return { kind: "contract", id: decoded(segment), segment, slash: Boolean(trailing), file: fileSlash ? `${file}/` : file };
}

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.6 var(--font-body)}
.skip{position:absolute;left:-999px}.skip:focus{left:12px;top:12px;background:var(--card);padding:8px 12px;border:1px solid var(--rule-strong);border-radius:6px}
.mta{max-width:820px;margin:auto;padding:28px 22px 72px}
.mta h1,.mta h2{font-family:var(--font-nameplate);overflow-wrap:anywhere}
.mta h1{font-size:clamp(1.8rem,6vw,2.9rem);line-height:1.08;margin:.35em 0}
.mta h2{font-size:clamp(1.3rem,4vw,1.65rem);line-height:1.2;margin:1.5em 0 .4em}
.mta a{color:var(--oxblood)}
.mta-answer{font-size:1.18rem;line-height:1.55;color:var(--ink-soft);max-width:34em;margin:.6em 0 1.1em}
.mta-note{padding:12px 16px;border-left:3px solid var(--oxblood);background:var(--card)}
.mta-small{font:14px/1.5 var(--ui);color:var(--muted);overflow-wrap:anywhere}
.mta-table{border-collapse:collapse;width:100%;background:var(--card);font:15px/1.45 var(--font-body)}
.mta-table th,.mta-table td{text-align:left;vertical-align:top;padding:11px 12px;border-bottom:1px solid var(--rule)}
.mta-table thead th{border-bottom:2px solid var(--oxblood);font-size:13.5px}
.mta-table .num{text-align:right;font-variant-numeric:tabular-nums}
.mta-search{display:flex;flex-wrap:wrap;gap:10px;align-items:end;margin:1.2em 0}
.mta-search label{flex:1 1 280px;font:600 14px/1.5 var(--ui)}
.mta-search input{display:block;width:100%;box-sizing:border-box;margin-top:4px;min-height:44px;padding:8px 12px;font:16px/1.4 var(--font-body);color:var(--ink);background:var(--card);border:1px solid var(--rule-strong);border-radius:6px}
.mta-search button{min-height:44px;padding:8px 20px;font:600 15px/1.4 var(--ui);color:var(--paper);background:var(--oxblood);border:0;border-radius:6px;cursor:pointer}
.mta-list{list-style:none;padding:0;margin:1em 0}
.mta-list li{padding:14px 0;border-top:1px solid var(--rule)}
.mta-list a{font-weight:600;overflow-wrap:anywhere}
.mta-list span{display:block}
.mta-facts{display:grid;grid-template-columns:max-content 1fr;gap:4px 18px;margin:1.2em 0}
.mta-facts dt{font:600 14px/1.7 var(--ui)}.mta-facts dd{margin:0;overflow-wrap:anywhere}
.mta-foot{margin-top:3em;padding-top:1.2em;border-top:1px solid var(--rule);font:14px/1.6 var(--ui);color:var(--muted)}
@media(max-width:560px){
.mta-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.mta-table,.mta-table tbody,.mta-table tr{display:block}
.mta-table tr{padding:8px 0;border-bottom:1px solid var(--rule)}
.mta-table th,.mta-table td,.mta-table .num{display:flex;justify-content:space-between;gap:12px;padding:4px 12px;border:0;text-align:right}
.mta-table td::before{content:attr(data-label);font:14px/1.5 var(--ui);color:var(--muted);text-align:left}
.mta-table tbody th{font-weight:700}
.mta-facts{grid-template-columns:1fr;gap:0}.mta-facts dd{margin-bottom:.6em}
}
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
<div class="mta">
<main id="main" tabindex="-1">
${main}
</main>
<footer class="mta-foot">CityScroll is an unofficial reading aid. <a href="/guide/">Guide</a> · <a class="ask-with-ai-link" href="/use-with-ai/">Ask with AI</a> · <a href="/about.html">About the data</a> · <a href="/api.html">API and feeds</a></footer>
</div>
</body></html>
`;
}

const NOINDEX = '\n<meta name="robots" content="noindex,follow">';
const sourceLine = ({ source, read_at: readAt }) => `<p class="mta-small">These are past awards, not open bids. Source: <a href="${esc(source.url)}">${esc(source.name)}</a>, ${esc(source.publisher)}, read ${readOn(readAt)}.</p>`;

function table(head, rows, label) {
  return `<table class="mta-table" aria-label="${esc(label)}">
<thead><tr>${head.map(([name, num]) => `<th scope="col"${num ? ' class="num"' : ""}>${esc(name)}</th>`).join("")}</tr></thead>
<tbody>
${rows.map((row) => `<tr>${row.map((value, at) => (at === 0 ? `<th scope="row">${esc(value)}</th>` : `<td data-label="${esc(head[at][0])}"${head[at][1] ? ' class="num"' : ""}>${esc(value)}</td>`)).join("")}</tr>`).join("\n")}
</tbody></table>`;
}

const money = (value) => (value === null ? "Not given" : dollars(value));

/** The page for one contract, or one yearly record, from its published record. */
export function renderMtaContractPage(view, { inputSha256 = "", buildCommit = "" } = {}) {
  const numbered = view.kind === "numbered";
  const [newest] = view.lines;
  const respelled = view.company_names.length > 1;
  const head = [["Year"], ...(respelled ? [["Company"]] : []), ["Contract amount", true], ["Spent that year", true], ["Spent to date", true], ["Bids received", true]];
  const rows = view.lines.map((line) => [
    line.fiscal_year, ...(respelled ? [line.company] : []), money(line.contract_amount_usd), money(line.spent_in_year_usd), money(line.spent_to_date_usd),
    line.bids_received === null ? "Not given" : countOf(line.bids_received),
  ]);
  const facts = [
    ["Company", `<a href="${esc(mtaCompanyPath(view.company))}">${esc(view.company)}</a>`],
    ["Contract number", numbered ? esc(view.number) : ""],
    ["How it was awarded", esc(view.award_process)], ["Kind of work", esc(view.type)], ["Status", esc(view.status)],
    ["Awarded", esc(publishedDate(newest, "award_date"))], ["Began", esc(publishedDate(newest, "begin_date"))], ["Ends", esc(publishedDate(newest, "end_date"))],
  ].filter(([, value]) => value);
  const linked = (others) => `<ul>
${others.map((other) => `<li><a href="${esc(mtaEntryPath(other.id))}">${esc(other.fiscal_year)}: ${esc(other.company)}</a></li>`).join("\n")}
</ul>`;
  const lead = entryLead(view);
  const provenance = `${inputSha256 ? `\n<meta name="input-sha256" content="${inputSha256}">` : ""}${buildCommit ? `\n<meta name="build-commit" content="${buildCommit}">` : ""}`;
  return page({
    title: numbered ? `${view.description} (MTA contract ${view.number})` : `${view.description} (${newest.fiscal_year} MTA record)`,
    description: lead,
    url: view.url,
    head: `${numbered ? "" : NOINDEX}${provenance}\n<link rel="alternate" type="application/json" href="${esc(view.record.url)}">`,
    main: `<p class="node-kicker"><a href="${HOME}">MTA contracts since 2018</a></p>
<h1>${esc(view.description)}</h1>
<p class="mta-answer"><strong>${esc(lead)}</strong></p>${numbered ? "" : `
<p class="mta-note">${esc(view.note)} This is one year's record, not a whole contract.</p>`}
${table(head, rows, "What the State's list says each year")}
${view.line_count > view.lines.length ? `<p>${countOf(view.line_count - view.lines.length)} older lines are in the download.</p>\n` : ""}<p><a href="${esc(mtaEntryPath(view.id))}years.csv" download="cityscroll-mta-${esc(view.id)}.csv">Download</a></p>
<dl class="mta-facts">
${facts.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join("\n")}
</dl>${view.same_number.length ? `
<h2>Same number, another company</h2>
<p>The State reports contract ${esc(view.number)} for more than one company. Each has its own page.</p>
${linked(view.same_number)}` : ""}${view.other_years.length ? `
<h2>Possibly the same contract</h2>
<p>Other years' records that match on company, dates, amount and description. This is a lead, and no total uses it.</p>
${linked(view.other_years)}` : ""}
<p class="mta-small">The MTA's fiscal year is the calendar year. The list repeats a contract each year, so amounts from different years are not added. It does not say which MTA agency holds a contract.</p>
${sourceLine(view)}`,
  });
}

const csv = (value) => (/[",\r\n]/.test(String(value ?? "")) ? `"${String(value).replaceAll('"', '""')}"` : String(value ?? ""));

/** Every line as the State published it, newest first, with our reading of a broken date beside it. */
export function mtaContractCsv(document) {
  const dates = [["Awarded", "award_date"], ["Began", "begin_date"], ["Ends", "end_date"]];
  const head = ["Year", "Company", "Contract number", "Description", "Status", "Kind of work", "How it was awarded", ...dates.flatMap(([name]) => [name, `${name}, our reading`]),
    "Contract amount", "Spent that year", "Spent to date", "Balance", "Bids received"];
  return [head, ...document.lines.map((line) => [
    line.fiscal_year, line.company, document.number, line.description, line.status, line.type, line.award_process,
    ...dates.flatMap(([, field]) => [line[field], line.dates_read_as?.[field]]),
    line.contract_amount_usd, line.spent_in_year_usd, line.spent_to_date_usd, line.balance_usd, line.bids_received,
  ])].map((row) => `${row.map(csv).join(",")}\r\n`).join("");
}

function resultItem(item) {
  const years = item.first_fiscal_year === item.last_fiscal_year ? item.last_fiscal_year : `${item.first_fiscal_year} to ${item.last_fiscal_year}`;
  const what = item.kind === MTA_ENTRY_KINDS[0] ? `Contract ${item.number}` : "Yearly record, no contract number";
  const amount = item.contract_amount_usd === null ? "" : `Contract amount ${dollars(item.contract_amount_usd)}. `;
  return `<li><a href="${esc(mtaEntryPath(item.id))}">${esc(item.description)}</a><span>${esc(item.company)}</span><span class="mta-small">${esc(`${what} · ${years}`)}</span><span class="mta-small">${esc(`${amount}Spent in ${item.last_fiscal_year}: ${dollars(item.spent_in_last_year_usd)}`)}</span></li>`;
}

function paged(found, pageNumber, hrefAt) {
  const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
  const at = Math.min(Math.max(1, Math.trunc(Number(pageNumber)) || 1), pages);
  const turn = [
    at > 1 ? `<a rel="prev" href="${esc(hrefAt(at - 1))}">Previous</a>` : "",
    `Page ${countOf(at)} of ${countOf(pages)}`,
    at < pages ? `<a rel="next" href="${esc(hrefAt(at + 1))}">Next</a>` : "",
  ].filter(Boolean).join(" · ");
  return { at, shown: found.slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE), nav: pages > 1 ? `\n<nav aria-label="Pages of results">${turn}</nav>` : "" };
}

function hrefFor(base, query, at) {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (at > 1) params.set("page", String(at));
  return `${base}${params.size ? `?${params}` : ""}`;
}

const searchForm = (query) => `<form class="mta-search" action="${HOME}" method="get" role="search">
<label for="mta-q">Company, kind of work or contract number<input id="mta-q" name="q" type="search" maxlength="${QUERY_MAX}" value="${esc(query)}" autocomplete="off"></label>
<button type="submit">Search</button>
</form>`;

/** The search over the whole list. With nothing typed it lists the newest year's largest contracts first. */
export function renderMtaContractSearch(index, { query = "", pageNumber = 1 } = {}) {
  const { found, counts } = query ? findMtaEntries(index, { text: query }) : { found: index.columns.id.map((_, at) => at), counts: index.counts };
  const { at, shown, nav } = paged(found, pageNumber, (next) => hrefFor(HOME, query, next));
  const places = query ? findMtaCompanies(index, query) : [];
  const [first, last] = [index.fiscal_years.at(-1), index.fiscal_years[0]];
  const companies = places.length && at === 1 ? `
<h2>${places.length === 1 ? "Company" : `${countOf(places.length)} company names`}</h2>
<ul class="mta-list">
${places.slice(0, COMPANIES_SHOWN).map((place) => {
    const company = mtaCompanyAt(index, place);
    const [newest] = company.by_year;
    return `<li><a href="${esc(mtaCompanyPath(company.name))}">${esc(company.name)}</a><span class="mta-small">${esc(countsText(company))}</span><span class="mta-small">Spent in ${newest.fiscal_year}: ${dollars(newest.spent_usd)}</span></li>`;
  }).join("\n")}
</ul>${places.length > COMPANIES_SHOWN ? `\n<p class="mta-small">These ${COMPANIES_SHOWN} were paid the most.</p>` : ""}
<h2>Contracts and records</h2>` : "";
  const status = !found.length ? `Nothing in the list matches "${query}". Try fewer words, or another spelling of the company.`
    : query ? `${countsText(counts)} for "${query}".` : `${countsText(counts)}. Newest and largest first.`;
  return page({
    title: query ? `MTA contracts matching "${query}"` : "MTA contracts since 2018",
    description: `Look up what the MTA has bought and from whom, ${first} to ${last}: contract amounts, spending each year and bids received.`,
    url: `https://cityscroll.org${query ? HOME : hrefFor(HOME, "", at)}`,
    head: query ? NOINDEX : "",
    main: `<p class="node-kicker">Contracts</p>
<h1>MTA contracts since 2018</h1>
<p class="mta-answer">What the MTA has bought and from whom: contract amounts, spending in each year, and how many bids came in.</p>
${searchForm(query)}
<p role="status">${esc(status)}</p>${companies}${shown.length ? `
<ul class="mta-list">
${shown.map((place) => resultItem(mtaEntryAt(index, place))).join("\n")}
</ul>${nav}` : ""}
<h2>Why some records have no contract number</h2>
<p>The State's list repeats every contract each year. For ${countOf(index.counts.records_without_number)} of its rows the contract number was damaged, left blank, or replaced with a label such as "Multiple PO's". Those rows cannot be tied to a contract, so each is shown as one year's record and counted apart.</p>
${sourceLine(index)}`,
  });
}

/** One company's spending by year, and everything the list has under that name. */
export function renderMtaCompanyPage(index, place, { pageNumber = 1 } = {}) {
  const company = mtaCompanyAt(index, place);
  const { found } = findMtaEntries(index, { companies: [place] });
  const path = mtaCompanyPath(company.name);
  const { at, shown, nav } = paged(found, pageNumber, (next) => hrefFor(path, "", next));
  const [newest] = company.by_year;
  const lead = `The MTA reported spending ${dollars(newest.spent_usd)} with ${company.name} in ${newest.fiscal_year}.`;
  const [firstWord] = company.name.split(/\s+/);
  return page({
    title: `${company.name}: MTA contracts since 2018`,
    description: `${lead} ${countsText(company)}.`,
    url: `https://cityscroll.org${hrefFor(path, "", at)}`,
    main: `<p class="node-kicker"><a href="${HOME}">MTA contracts since 2018</a></p>
<h1>${esc(company.name)}</h1>
<p class="mta-answer"><strong>${esc(lead)}</strong></p>
${table([["Year"], ["Spent that year", true], ["Rows in the list", true]], company.by_year.map((year) => [year.fiscal_year, dollars(year.spent_usd), countOf(year.rows)]), "What the MTA reported spending each year")}
<p>Each year adds up every row under this name, with or without a contract number. Other spellings are separate companies here: <a href="${esc(hrefFor(HOME, firstWord, 1))}">search for "${esc(firstWord)}"</a>.</p>
<h2>Contracts and records</h2>
<p>${esc(countsText(company))}.</p>
<ul class="mta-list">
${shown.map((entry) => resultItem(mtaEntryAt(index, entry))).join("\n")}
</ul>${nav}
${sourceLine(index)}`,
  });
}

/** Contracts with a number. Yearly records are not listed for search engines. */
export function renderMtaContractSitemap(index) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${index.columns.id.filter((_, at) => index.columns.kind[at] === 0).map((id) => `  <url><loc>${mtaEntryUrl(id)}</loc></url>`).join("\n")}
</urlset>
`;
}

// ── Answering an address ─────────────────────────────────────────────────

const HTML = "text/html; charset=utf-8";
const HELD = "public, max-age=300";
let held = null;

async function readIndex(read) {
  const list = await read(`${DATA_PATH}list.json`);
  if (!list?.ok) return null;
  const etag = list.headers.get("etag");
  if (held && etag && held.etag === etag) {
    await list.body?.cancel();
    return held.index;
  }
  const companies = await read(`${DATA_PATH}companies.json`);
  if (!companies?.ok) return null;
  const index = mtaContractIndex(await list.json(), await companies.json());
  held = { etag, index };
  return index;
}

function unread() {
  return new Response("This page could not be read. Please try again.", {
    status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "60" },
  });
}

/**
 * Answers an MTA contract address. `read(path)` fetches one published file from
 * CityScroll's store and `buildCommit()` names the deployed build. Something
 * the list does not hold is `notFound()`; a store that does not answer is a
 * 503, so a contract is never called missing because a read failed.
 */
export async function handleMtaContractPage(request, route, { read, buildCommit, notFound }) {
  const url = new URL(request.url);
  const send = (body, type = HTML) => new Response(request.method === "HEAD" ? null : body, {
    status: 200, headers: { "Content-Type": type, "Cache-Control": HELD, "X-Content-Type-Options": "nosniff" },
  });
  const move = (path) => Response.redirect(`${url.origin}${path}`, 301);
  if (route.kind === "search" && !route.slash) return move(`${HOME}${url.search}`);
  if (route.kind === "company" && !route.name) return route.segment ? notFound() : move(HOME);
  if (route.kind !== "contract") {
    const index = await readIndex(read).catch(() => null);
    if (!index) return unread();
    const pageNumber = url.searchParams.get("page") || 1;
    if (route.kind === "sitemap") return send(renderMtaContractSitemap(index), "application/xml; charset=utf-8");
    if (route.kind === "search") return send(renderMtaContractSearch(index, { query: clean(url.searchParams.get("q")), pageNumber }));
    const place = index.places.get(mtaCompanyKey(route.name));
    if (place === undefined) return notFound();
    const slug = mtaCompanySlug(index.companies[place][0]);
    if (route.segment !== slug || !route.slash) return move(`/mta-contracts/companies/${slug}/${url.search}`);
    return send(renderMtaCompanyPage(index, place, { pageNumber }));
  }
  const id = mtaEntryId(route.id);
  if (!id || id.length > 80 || !["", "years.csv"].includes(route.file)) return notFound();
  const path = `${DATA_PATH}${id}.json`;
  const response = await read(path);
  // The store says what it does not hold; any other miss is a store that is not ready.
  if (response?.status === 404) {
    if ((await response.json().catch(() => null))?.error !== "mta_contract_not_found") return unread();
    const index = await readIndex(read).catch(() => null);
    if (!index) return unread();
    // A number the State reports for several companies leads to all of them.
    return mtaContractsUnder(index, id).length ? Response.redirect(`${url.origin}${hrefFor(HOME, id, 1)}`, 302) : notFound();
  }
  if (!response?.ok) return unread();
  if (route.segment !== id || !route.slash) return move(`${mtaEntryPath(id)}${route.file}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let document;
  try { document = JSON.parse(new TextDecoder().decode(bytes)); } catch { return unread(); }
  if (route.file) return send(mtaContractCsv(document), "text/csv; charset=utf-8");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const inputSha256 = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const view = mtaEntryView(document, { record: { url: `https://api.cityscroll.org${path}`, sha256: inputSha256 } });
  return send(renderMtaContractPage(view, { inputSha256, buildCommit: await buildCommit() }));
}
