/**
 * Shared static document chrome for CityScroll node pages.
 *
 * Notice detail and standalone civic documents share one composed-page visual
 * standard: compact mast first, primary identity next, enrichment after it.
 * Standalone exam / parcel /
 * pack / digest / agency documents inherit the same layout grammar through
 * these helpers + civic-documents.css node-* rules.
 *
 * Reader-surface rules (same shape as `sub_outreach.mjs` / property commercial
 * sale-gate): show a section only when it has reader-usable content; never
 * announce our own data gaps ("not yet shown", "not available"); never print
 * internal pipeline keys or subject-reference ids. Keep plain-English source
 * attribution and world-fact limits (e.g. individual scores are not public).
 */

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function prefixFor(assetPrefix) {
  const value = String(assetPrefix || "/");
  return value.endsWith("/") ? value : `${value}/`;
}

function classNames(...parts) {
  return parts.flatMap((part) => String(part || "").split(/\s+/)).filter(Boolean).join(" ");
}

import { officialSourceLink } from "./affordance_grammar.mjs";
import { renderAskWithAiLink } from "./ai_discovery.mjs";
import { appendPlaceContextToHref, placeContextFromScope } from "./place_context.mjs";
import { resolveTraversalBackHref, traversalFromHref } from "./traversal_path.mjs";

export function renderCivicDocumentAssets(assetPrefix = "/") {
  const prefix = prefixFor(assetPrefix);
  return `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="${esc(`${prefix}brand.css`)}">
<link rel="stylesheet" href="${esc(`${prefix}civic-documents.css`)}">`;
}

/**
 * The browser boot for the shared in-place calendar event preview (PX-01).
 * Rendered documents that mount a compact month include this so the preview
 * affordance is offered by exactly the documents whose behaviour is listening.
 */
export function renderCalendarEventPreviewScript(assetPrefix = "/") {
  const prefix = prefixFor(assetPrefix);
  return `<script type="module" src="${esc(`${prefix}calendar_event_preview_boot.mjs`)}"></script>`;
}

function brandMark() {
  return `<svg class="brand-mark" viewBox="0 0 64 64" aria-hidden="true">
    <path d="M14 5h29l8 8v42a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4Z" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linejoin="round"/>
    <path d="M43 5v10h8M20 23h22M20 31h22M20 49v-9h7v9h5V36h7v13h5v-6h7" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}

/** The magnifier beside the Search link. Decorative: the link text names it. */
function searchMark() {
  return `<svg class="document-nav-search-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="2.25"/><path d="m15.5 15.5 5 5" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"/></svg>`;
}

/**
 * Primary routes, with the catalog key each label is read from. Documents that
 * load i18n.js translate the label in place through data-i18n; documents built
 * per language pass `translate` instead. "Primary" has no short key of its own:
 * the guide binds any phrase that matches a short key, so a new one would
 * change the identity of guide sentences already translated.
 */
const MAST_ROUTES = Object.freeze([
  ["leads", "Leads", "nav_leads"],
  ["now", "Now", "now_title"],
  ["near-you", "Near you", "near_you_entry_title"],
  ["following", "Following", "tab_alerts"],
  ["browse", "Records", "nav_records"],
]);

/**
 * The one header every hub document carries. Its mark opens the hub's first
 * page, /leads/; the site root belongs to the organization's front door.
 */
export function renderCivicDocumentMast({ current, siteBase = "", surfaceClass = "", scope = null, translate = value => value } = {}) {
  const base = String(siteBase || "").replace(/\/$/, "");
  const context = placeContextFromScope(scope);
  const anchor = (route) => {
    const href = appendPlaceContextToHref(`${base}/${route}/`, context);
    return `${current === route ? ' aria-current="page"' : ""} href="${esc(href)}"`;
  };
  const links = MAST_ROUTES
    .map(([route, label, key]) => `<a${anchor(route)} data-i18n="${key}">${esc(translate(label))}</a>`)
    .concat(`<a${anchor("search")} class="document-nav-search">${searchMark()}<span data-i18n="search_label">${esc(translate("Search"))}</span></a>`)
    .join(" ");
  const classes = classNames("document-mast", surfaceClass);
  return `<header class="${esc(classes)}"><div class="document-mast-inner">
    <a class="document-brand brand-lockup home" href="${esc(`${base}/leads/`)}" aria-label="${esc(translate("CityScroll Data Hub"))}" data-i18n-aria="brand_hub_aria">${brandMark()}<span>CityScroll</span></a>
    <nav class="document-nav" aria-label="${esc(translate("Primary"))}" data-i18n-aria="guide_text_efe10c80ec8a9f38">${links}</nav>
  </div></header>`;
}

/** Shared back-link row above a node-document hero. */
export function renderNodeBack({ href, label, extraClass = "", currentHref = "" } = {}) {
  if (!href || !label) return "";
  const carriedHref = currentHref || globalThis.location?.href || "";
  const traversal = traversalFromHref(carriedHref);
  const resolvedHref = resolveTraversalBackHref(carriedHref, href);
  const backState = traversal.hops.length ? "traversal" : "fallback";
  return `<p class="${esc(classNames("node-back", extraClass))}"><a href="${esc(resolvedHref)}" data-route-back="${backState}" data-traversal-back-fallback="${esc(href)}">${esc(label)}</a></p>`;
}

import { externalReturnSpec } from "./external_bridge.mjs";

export { externalReturnSpec };

/**
 * Notice and procurement documents share this return. When a configured
 * external product bridge matches the URL's `?from=` token, replace the
 * collection back-link with that bridge's return link; every other visit keeps
 * the caller's fallback label and address.
 */
export function renderDocumentContextBack({
  fallbackHref,
  fallbackLabel,
  currentHref = "",
  extraClass = "",
  externalBridge = null,
  env = null,
} = {}) {
  const externalReturn = externalReturnSpec(currentHref, { externalBridge, env });
  if (externalReturn) {
    return `<p class="${esc(classNames("node-back", "product-return", extraClass))}"><a href="${esc(externalReturn.href)}">${esc(externalReturn.label)}</a></p>`;
  }
  return renderNodeBack({
    href: fallbackHref,
    label: fallbackLabel,
    currentHref,
    extraClass,
  });
}

/**
 * Shared document actions (Watch / Copy / Print / Download).
 * `items` is an array of { kind: "link"|"button", label, href?, primary?, attrs? }.
 */
export function renderNodeActions(items = [], { ariaLabel = "Document actions", exportClass = "", extraClass = "" } = {}) {
  const buttons = (Array.isArray(items) ? items : []).map((item) => {
    const classes = classNames("node-action", item.primary ? "primary" : "", item.className || "");
    const attrPairs = Object.entries(item.attrs || {})
      .filter(([, value]) => value != null && value !== false)
      .map(([key, value]) => value === true ? ` ${esc(key)}` : ` ${esc(key)}="${esc(value)}"`)
      .join("");
    if (item.kind === "link") {
      return `<a class="${esc(classes)}" href="${esc(item.href || "#")}"${item.external ? ' target="_blank" rel="noopener noreferrer"' : ""}${attrPairs}>${esc(item.label)}</a>`;
    }
    if (item.kind === "source") {
      return officialSourceLink({
        href: item.href || "#",
        label: item.label,
        className: classes,
        attributes: item.attrs || {},
        escape: esc,
        newTabLabel: item.newTabLabel || "",
      });
    }
    return `<button class="${esc(classes)}" type="button"${attrPairs}>${esc(item.label)}</button>`;
  }).join("");
  const exportAttr = exportClass ? ` data-export-class="${esc(exportClass)}"` : "";
  return `<nav class="${esc(classNames("node-actions", extraClass))}" aria-label="${esc(ariaLabel)}"${exportAttr}>${buttons}</nav>`;
}

/** Every language a CityScroll document can ship in, as its readers name it. */
export const DOCUMENT_LANGUAGES = Object.freeze([
  { code: "en", label: "English" },
  { code: "es", label: "Español" },
  { code: "zh-Hans", label: "中文（简体）" },
  { code: "ru", label: "Русский" },
  { code: "bn", label: "বাংলা" },
  { code: "ht", label: "Kreyòl ayisyen" },
  { code: "ko", label: "한국어" },
  { code: "fr", label: "Français" },
  { code: "pl", label: "Polski" },
  { code: "ar", label: "العربية", dir: "rtl" },
  { code: "ur", label: "اردو", dir: "rtl" },
].map(Object.freeze));

export const ALL_DOCUMENT_LANGUAGES = Object.freeze(DOCUMENT_LANGUAGES.map(({ code }) => code));

/**
 * The one language control, always in the footer. `languages` lists what this
 * document can actually render: with a choice to make it is a labelled select,
 * and an English-only document says so in words rather than offering a language
 * it cannot show. `after` carries a document's own no-script links or script.
 */
export function renderDocumentLanguage({
  languages = ["en"],
  current = "en",
  translate = value => value,
  after = "",
} = {}) {
  const offered = DOCUMENT_LANGUAGES.filter(({ code }) => languages.includes(code));
  if (offered.length < 2) return '<p class="document-language" data-document-language="only">Language: English</p>';
  const options = offered.map(({ code, label, dir }) =>
    `<option value="${esc(code)}" lang="${esc(code)}"${dir ? ` dir="${dir}"` : ""}${code === current ? " selected" : ""}>${esc(label)}</option>`).join("");
  return `<div class="document-language" data-document-language="choice"><label for="langSelect" data-i18n="lang_switcher_label">${esc(translate("Language"))}</label> <select id="langSelect" autocomplete="off">${options}</select>${after}</div>`;
}

/** Shared footer line for static node documents. */
export function renderNodeFooter({
  text = "CityScroll is an unofficial reading aid.",
  siteBase = "",
  aboutHref = `${siteBase}/about.html`,
  guideHref = `${siteBase}/guide/`,
  extraClass = "",
  translate = value => value,
  developerLinks = "",
  languageControl = renderDocumentLanguage(),
} = {}) {
  const developers = developerLinks
    ? ` <span class="node-footer-developers">${esc(translate("For developers"))}: ${developerLinks}</span>`
    : "";
  return `<footer class="${esc(classNames("node-footer", extraClass))}">${esc(translate(text))} <a href="${esc(guideHref)}">${esc(translate("Guide"))}</a> · ${renderAskWithAiLink({ href: `${siteBase}/use-with-ai/`, translate })} · <a href="${esc(aboutHref)}">${esc(translate("About the data"))}</a>.${developers}${languageControl}</footer>`;
}

/**
 * Render a node-document section only when body markup is non-empty.
 * Empty / whitespace-only body → "" (omit the whole section, including heading).
 * Mirrors sub-outreach and property-commercial "paint nothing when absent".
 */
export function renderNodeSection({
  heading,
  body,
  headingId = "",
  exportClass = "",
  extraClass = "",
  attrs = {},
} = {}) {
  const content = String(body ?? "").trim();
  if (!content) return "";
  const h2 = heading
    ? (headingId
      ? `<h2 id="${esc(headingId)}">${esc(heading)}</h2>`
      : `<h2>${esc(heading)}</h2>`)
    : "";
  const exportAttr = exportClass ? ` data-export-class="${esc(exportClass)}"` : "";
  const labelled = headingId ? ` aria-labelledby="${esc(headingId)}"` : "";
  const attrPairs = Object.entries(attrs || {})
    .filter(([, value]) => value != null && value !== false && value !== "")
    .map(([key, value]) => value === true ? ` ${esc(key)}` : ` ${esc(key)}="${esc(value)}"`)
    .join("");
  return `<section class="${esc(classNames("node-section", extraClass))}"${labelled}${exportAttr}${attrPairs}>${h2}${content}</section>`;
}

/** Reader-facing source links and context, when a document needs them. */
export function renderNodeProvenance({
  note,
  sourceItems = [],
  heading = "",
  headingId = "",
  exportClass = "object_provenance",
  extraClass = "",
} = {}) {
  const prose = String(note ?? "").trim();
  const items = (Array.isArray(sourceItems) ? sourceItems : [])
    .map((item) => {
      if (item == null) return "";
      if (typeof item === "string") {
        const text = item.trim();
        return text ? `<li>${text}</li>` : "";
      }
      const label = String(item.label || item.html || "").trim();
      if (!label) return "";
      // `html` is trusted pre-escaped markup from the caller (e.g. an <a>).
      if (item.html) return `<li>${item.html}</li>`;
      if (item.href) {
        return `<li>${officialSourceLink({ href: item.href, label, className: "node-source-link", escape: esc })}</li>`;
      }
      return `<li>${esc(label)}</li>`;
    })
    .filter(Boolean);
  if (!prose && !items.length) return "";
  const list = items.length ? `<ul>${items.join("")}</ul>` : "";
  const body = `${prose ? `<p>${prose.includes("<") ? prose : esc(prose)}</p>` : ""}${list}`;
  return renderNodeSection({
    heading,
    body,
    headingId,
    exportClass,
    extraClass,
  });
}

/**
 * Phrases that announce our own data gaps on node pages. Used by tests and
 * surface-load sampling — not for silent auto-rewrites of free text.
 */
export const NODE_PAGE_ABSENCE_PHRASES = Object.freeze([
  "not published",
  "sources and limits",
  "unpublished values remain unlinked",
  "not yet shown",
  "not yet shown here",
  "not available yet",
  "not available in this",
  "no data",
  "none in this materialization",
  "are not yet shown",
  "post-cycle aggregates are not yet",
  "snapshot source keys",
  "subject reference:",
  "materialization methods:",
]);

/** Detect reader-facing absence / internal-id cruft in rendered node HTML. */
export function detectNodePageCruft(html) {
  // This one sentence is the parcel page's reader explanation of a checked
  // kind with no city record. The shorter "not published" token still flags
  // every other absence line.
  const text = String(html || "").toLowerCase().replaceAll("the city has not published this for this lot", "");
  return NODE_PAGE_ABSENCE_PHRASES.filter((phrase) => text.includes(phrase));
}

/** Fail closed at the final node-document render boundary. */
export function gateNodePageRender(html) {
  const cruft = detectNodePageCruft(html);
  if (cruft.length) {
    throw new Error(`Node page contains reader-facing cruft: ${cruft.join(", ")}`);
  }
  return html;
}
