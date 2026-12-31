// 'How stories like these were found' method cards for /leads/ and /leads/method/.
//
// Each card summarizes a published New York investigative story in our own
// words, links to the original article, names the two kinds of record put side
// by side, explains what the records alone could not show, and links 'The same
// test today' to the live lead or question with its current figure from
// site/data/leads.json. An unknown lead slug or malformed/non-HTTPS link fails
// validation.

import { projectLeadDetail } from "../capabilities/leads.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";

export const LEAD_METHOD_PATH = "/leads/method/";
export const LEAD_METHOD_URL = "https://cityscroll.org/leads/method/";
export const LEAD_METHOD_DATA_PATH = "/data/lead_method_cards.json";
export const LEAD_METHOD_SCHEMA = "cityscroll.lead_method_cards.v1";

const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

function isValidHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && Boolean(parsed.hostname) && parsed.hostname.includes(".");
  } catch {
    return false;
  }
}

/** Validate method cards against site/data/leads.json and return resolved view rows. */
export function resolveMethodCards(leadsDocument, cardsDocument) {
  if (!cardsDocument || typeof cardsDocument !== "object" || cardsDocument.schema !== LEAD_METHOD_SCHEMA) {
    throw new Error(`method cards schema must be ${LEAD_METHOD_SCHEMA}`);
  }
  if (!Array.isArray(cardsDocument.cards) || !cardsDocument.cards.length) {
    throw new Error("method cards must contain a non-empty cards array");
  }
  const resolved = [];
  for (const card of cardsDocument.cards) {
    if (!card || typeof card !== "object") throw new Error("invalid method card entry");
    if (!card.id || !card.story || !card.outlet || !card.year) {
      throw new Error(`method card ${card.id || "?"} is missing required text fields`);
    }
    if (!isValidHttpsUrl(card.article_url)) {
      throw new Error(`method card ${card.id} has an invalid or non-HTTPS article_url: ${card.article_url}`);
    }
    if (!Array.isArray(card.records_compared) || card.records_compared.length < 2) {
      throw new Error(`method card ${card.id} must name at least two kinds of record put side by side`);
    }
    if (!card.what_records_could_not_show) {
      throw new Error(`method card ${card.id} must state what the records could not show`);
    }
    const lead = projectLeadDetail(leadsDocument, card.lead_slug);
    if (!lead) {
      throw new Error(`method card ${card.id} names unknown lead slug: ${card.lead_slug}`);
    }
    resolved.push({
      id: card.id,
      story: card.story,
      outlet: card.outlet,
      year: card.year,
      article_url: card.article_url,
      records_compared: card.records_compared,
      what_records_could_not_show: card.what_records_could_not_show,
      lead_slug: lead.slug,
      lead_title: lead.title,
      count: lead.count,
      out_of: lead.out_of,
      out_of_label: lead.out_of_label,
      lead_href: `/leads/${lead.slug}`,
      question_href: typeof card.question_href === "string" && card.question_href.startsWith("/") ? card.question_href : null,
      test_label: card.test_label || lead.title,
    });
  }
  return resolved;
}

export const METHOD_CARDS_FRONT_STYLE = `
.method-strip-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;list-style:none;margin:18px 0 0;padding:0}
.method-card{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:18px 20px;display:flex;flex-direction:column;gap:10px}
.method-card-kicker{font:700 .72rem/1.3 var(--ui);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.method-card-story{font:600 1.02rem/1.35 var(--font-display);color:var(--ink)}
.method-card-records{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:0;padding:0}
.method-card-records li{font:600 .74rem/1.35 var(--ui);color:var(--color-brand);background:var(--cs-action-tint);border:1px solid var(--cs-action-tint-border);border-radius:5px;padding:2px 8px}
.method-card-limits{font-size:.87rem;line-height:1.45;color:var(--ink-soft)}
.method-card-today{margin-top:auto;padding-top:10px;border-top:1px solid var(--rule);font-size:.9rem;line-height:1.45}
.method-card-today a{font-weight:600}
.method-card-figure{display:block;margin-top:2px;font-size:.84rem;color:var(--muted)}
.method-strip-more{margin-top:14px!important;font-size:.95rem}
`;

function renderOneMethodCard(card, { full = false } = {}) {
  const figureText = `${FORMAT_NUMBER.format(card.count)} of ${FORMAT_NUMBER.format(card.out_of)} ${card.out_of_label}`;
  return `<li class="method-card" id="${esc(card.id)}" data-method-card="${esc(card.id)}" data-method-lead="${esc(card.lead_slug)}" data-method-count="${esc(card.count)}" data-method-out-of="${esc(card.out_of)}">
<p class="method-card-kicker"><a href="${esc(card.article_url)}" rel="noopener noreferrer">${esc(card.outlet)}, ${esc(card.year)}</a></p>
<p class="method-card-story">${esc(card.story)}</p>
<ul class="method-card-records" aria-label="Records put side by side">
${card.records_compared.map((kind) => `<li>${esc(kind)}</li>`).join("\n")}
</ul>
${full ? `<p class="method-card-limits"><strong>What the records could not show:</strong> ${esc(card.what_records_could_not_show)}</p>` : `<p class="method-card-limits">${esc(card.what_records_could_not_show)}</p>`}
<div class="method-card-today">
<p><strong>The same test today:</strong> <a href="${esc(card.lead_href)}">${esc(card.test_label)} <span aria-hidden="true">→</span></a></p>
<span class="method-card-figure" data-method-figure>${esc(figureText)}</span>${full && card.question_href ? `\n<p><a href="${esc(card.question_href)}">See the related starting question</a></p>` : ""}
</div>
</li>`;
}

/** Compact section rendered on the /leads/ front page. */
export function renderMethodCardsSection(leadsDocument, cardsDocument) {
  const cards = resolveMethodCards(leadsDocument, cardsDocument);
  return `<section class="leads-section" id="method-cards" aria-labelledby="method-cards-title" data-leads-method-cards>
<h2 id="method-cards-title">How stories like these were found</h2>
<p class="leads-sub">Published New York reporting, the two kinds of record each story put side by side, what reporting it still took, and the same check on today&#39;s files.</p>
<ul class="method-strip-grid">
${cards.map((card) => renderOneMethodCard(card, { full: false })).join("\n")}
</ul>
<p class="method-strip-more"><a href="${LEAD_METHOD_PATH}">Read all method cards in full <span aria-hidden="true">→</span></a></p>
</section>`;
}

const FULL_PAGE_STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-body)}
.method-doc{max-width:960px;margin:auto;padding:0 28px 72px}
.method-doc h1,.method-doc h2{font-family:var(--font-display);letter-spacing:-.01em;line-height:1.15;margin:0}
.method-doc p{margin:0}
.method-doc a{color:var(--color-action);text-underline-offset:3px}
.method-doc a:hover{color:var(--color-action-hover)}
.method-crumb{padding-top:24px;font:500 .875rem/1.4 var(--ui);color:var(--muted)}
.method-crumb a{color:var(--ink-soft);text-decoration:none}
.method-header{padding:16px 0 8px}
.method-header h1{font-size:clamp(1.9rem,4.5vw,2.9rem);letter-spacing:-.02em}
.method-lede{margin-top:12px!important;font-size:1.08rem;color:var(--ink-soft);max-width:46em}
.method-full-list{list-style:none;margin:28px 0 0;padding:0;display:grid;gap:20px}
${METHOD_CARDS_FRONT_STYLE}
.method-doc .node-footer{margin-top:48px}
@media(max-width:720px){.method-doc{padding:0 18px 56px}}
`;

/** Full standalone page at /leads/method/. */
export function renderLeadMethodPage(leadsDocument, cardsDocument) {
  const cards = resolveMethodCards(leadsDocument, cardsDocument);
  const title = "How stories like these were found · Leads · CityScroll";
  const description = "New York public-records investigations summarized in our own words with the records compared, what the records could not show, and the same check on current City files.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${LEAD_METHOD_URL}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${FULL_PAGE_STYLE}</style>
<meta name="leads-published" content="${esc(leadsDocument.generated_at)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="How stories like these were found">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${LEAD_METHOD_URL}">
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="method-doc">
<main id="main" tabindex="-1" data-lead-method-page data-method-count="${cards.length}">
<nav class="method-crumb" aria-label="Breadcrumb"><a href="/leads/">Leads</a> <span aria-hidden="true">›</span> Method cards</nav>
<header class="method-header">
<h1>How stories like these were found</h1>
<p class="method-lede">Each card summarizes a published New York story in our own words and links to the original reporting. Every figure under &#8220;The same test today&#8221; is read directly from today&#39;s published lead file.</p>
</header>
<ul class="method-full-list">
${cards.map((card) => renderOneMethodCard(card, { full: true })).join("\n")}
</ul>
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>
</body></html>
`;
}

/** Edge handler for /leads/method/ (and 301 redirect from /leads/method). */
export async function handleLeadMethodPage(request, route, { read }) {
  const url = new URL(request.url);
  if (!route.slash) {
    url.pathname = LEAD_METHOD_PATH;
    return Response.redirect(url.toString(), 301);
  }
  try {
    const [leadsRes, cardsRes] = await Promise.all([
      read("/data/leads.json"),
      read(LEAD_METHOD_DATA_PATH),
    ]);
    if (!leadsRes?.ok || !cardsRes?.ok) {
      return new Response("This page could not be read. Please try again.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
      });
    }
    const html = renderLeadMethodPage(JSON.parse(await leadsRes.text()), JSON.parse(await cardsRes.text()));
    return new Response(request.method === "HEAD" ? null : html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
    });
  } catch {
    return new Response("This page could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
}
