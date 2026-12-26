// Public page of questions checked against City records. Static render of
// site/data/investigate_questions.json: prose there carries {figure} tokens, so
// each number on the page has one home and an unused or missing one fails.

import { escapeAiDiscoveryHtml as esc } from "../../site/ai_discovery.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "../../site/civic_document_chrome.mjs";
import { formatHumanDate } from "../../site/human_date.mjs";

export const INVESTIGATE_PATH = "/investigate/";
export const INVESTIGATE_SCHEMA = "cityscroll.investigate_questions.v1";
const TITLE = "Questions you can check against the record";
const DESCRIPTION = "Questions about New York City contracts, bids and capital projects, with what was counted, the usual explanation and what the count does not show.";
const CONTACT_URL = "https://cityscroll.org/about.html#contact";
const PROSE = Object.freeze(["read", "found", "usual_explanation", "does_not_show"]);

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

function fill(template, figures, used, where) {
  return String(template).replace(/\{([^}]+)\}/g, (_, token) => {
    const [kind, argument] = token.split(":");
    if (argument !== undefined) {
      if (kind === "date") return shownDate(argument);
      if (kind === "year" && /^\d{4}$/.test(argument)) return argument;
      if (kind === "money") return formatFigure({ value: Number(argument), unit: "usd" });
    }
    if (!Object.hasOwn(figures, token)) throw new Error(`${where}: no figure named ${token}`);
    used.add(token);
    return formatFigure(figures[token]);
  });
}

function entryView(entry, sources) {
  const figures = entry.figures || {};
  const used = new Set();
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
  const unused = Object.keys(figures).filter((key) => !used.has(key));
  if (unused.length) throw new Error(`${entry.id}: figures not shown on the page: ${unused.join(", ")}`);
  return view;
}

export function buildInvestigateView(data) {
  if (data?.schema !== INVESTIGATE_SCHEMA) throw new Error("Unknown questions file");
  const view = (entry) => entryView(entry, data.sources);
  return { questions: data.questions.map(view), set_aside: data.set_aside.map(view) };
}

const row = (term, body) => `<div><dt>${term}</dt><dd>${body}</dd></div>`;
const sourceLinks = (entry) => entry.sources
  .map((source) => `<a href="${esc(source.url)}">${esc(source.name)}</a><span class="investigate-read-on"> read ${esc(source.read_on)}</span>`)
  .join("<br>");

function renderExample({ contract_id: id, agency, vendor, text }) {
  const href = `https://www.checkbooknyc.com/smart_search/citywide?search_term=${encodeURIComponent(id)}`;
  return `${esc(agency)}, ${esc(vendor)}: this contract ${esc(text)}<br><a href="${esc(href)}">Find ${esc(id)} on Checkbook NYC</a>`;
}

function renderEntry(entry, { aside = false } = {}) {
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

const renderEntries = (entries, options) => `<ul class="investigate-list">
${entries.map((entry) => renderEntry(entry, options)).join("\n")}
</ul>`;

export function renderInvestigatePage(data) {
  const view = buildInvestigateView(data);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${TITLE} · CityScroll</title>
<meta name="description" content="${esc(DESCRIPTION)}">
<link rel="canonical" href="https://cityscroll.org${INVESTIGATE_PATH}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}</head>
<body class="investigate-body"><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "browse" })}
<main id="main" class="investigate-page" tabindex="-1">
<header>
<h1>${TITLE}</h1>
<p class="investigate-lede">Each entry asks one question of the City's own records. It gives what was counted, the usual explanation, and what the count leaves open. Questions that came up empty are here too.</p>
</header>
<section aria-labelledby="how-to-read">
<h2 id="how-to-read">How to read this page</h2>
<p>These are counts from public records. A count is a place to start asking, not a finding about any agency or vendor. Each one is true of the records on the day they were read, and the official source may have changed since.</p>
<p>See something wrong? <a href="${CONTACT_URL}">Tell us how to fix it</a></p>
</section>
<section aria-labelledby="to-check">
<h2 id="to-check">Questions with something to check</h2>
${renderEntries(view.questions)}
</section>
<section aria-labelledby="set-aside">
<h2 id="set-aside">Checked and set aside</h2>
<p>These questions were tested and the records did not support a pattern. They are listed so you know what has been checked.</p>
${renderEntries(view.set_aside, { aside: true })}
</section>
</main>
${renderNodeFooter()}
</body></html>
`;
}
