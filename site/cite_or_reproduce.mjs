/**
 * "Cite or reproduce": one small fixed row at the foot of every record page
 * and every filtered list page.
 *
 * Up to three controls, in this order:
 *
 *   Copy citation             always present. The copied text names the record
 *                             or list, the official source, the data release it
 *                             was read from, the date of the record and the date
 *                             the data was retrieved.
 *   Download the query        only when the page holds a query receipt for its
 *                             population (site/research_replay.mjs).
 *   View as of another date   only when this record type has an as-of read
 *                             (site/civic_time_ledger.mjs).
 *
 * A control the page cannot honour is left out, never shown disabled. Copy
 * link, Print and the JSON / XLSX downloads ride in the same row as quiet
 * secondary controls; callers pass their existing markup so their handlers and
 * data attributes keep working.
 *
 * Everything here is pure; the copy button is wired by the dependency-free
 * site/cite_or_reproduce_client.mjs, which pages load as a module. No clock is read: the record date and the retrieval date come
 * from the data the page was built from. A missing date is left out of the
 * citation, never guessed.
 */

import { asOfHref } from "./civic_time_ledger.mjs";
import { formatHumanDate } from "./human_date.mjs";
import { researchReplayReceiptJson } from "./research_replay.mjs";

export const CITE_OR_REPRODUCE_ATTR = "data-cite-reproduce";
export const CITE_CONTROL_ATTR = "data-cite-control";
export const CITE_AS_OF_TARGET = "ctl-as-of";

/** English source strings; pages retarget them through `t()` and the language catalogs. */
export const CITE_OR_REPRODUCE_STRINGS = Object.freeze({
  cite_reproduce_title: "Cite or reproduce",
  cite_copy_link: "Copy link",
  cite_copy_dated_link: "Copy dated link",
  cite_copy_citation: "Copy citation",
  cite_download_query: "Download the query",
  cite_view_as_of: "View as of another date",
  cite_sources_csv: "Sources (CSV)",
  cite_sources_json: "Sources (JSON)",
  cite_download_card_svg: "Download card (SVG)",
  cite_download_card_png: "Download card (PNG)",
  cite_link_copied: "Link copied",
  cite_dated_link_copied: "Dated link copied",
  cite_copied: "Citation copied",
  cite_card_png_downloaded: "Card PNG downloaded",
  cite_dated_guarantee: "The dated link keeps showing this read, even after newer reads are published.",
  cite_text_source: "Source: {source}.",
  cite_text_record_date: "Record date: {date}.",
  cite_text_release: "Data release: {release}.",
  cite_text_retrieved: "Retrieved {date}.",
});

function defaultEscape(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function translator(translate) {
  return (key, vars = {}) => {
    const fallback = CITE_OR_REPRODUCE_STRINGS[key] ?? key;
    let text = null;
    if (typeof translate === "function") {
      try { text = translate(key, vars); } catch { text = null; }
    }
    if (typeof text !== "string" || !text || text === key) text = fallback;
    return text.replace(/\{([a-z]+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole));
  };
}

function absoluteUrl(url) {
  const value = clean(url);
  if (!value) return "";
  try {
    return new URL(value, "https://cityscroll.org").href;
  } catch {
    return "";
  }
}

/**
 * The citation text. `name` is the record or list title; `source` the official
 * publisher (name and optional link); `release` the data release the page was
 * read from; `recordDate` the record's own published date; `retrievedDate`
 * when that release retrieved it from the source. Missing parts are left out.
 */
export function buildCitationText({
  name = "",
  source = null,
  release = "",
  recordDate = null,
  retrievedDate = null,
  retrievedText = "",
  url = "",
  lang = "en",
  translate,
} = {}) {
  const t = translator(translate);
  const title = clean(name);
  const sourceName = clean(typeof source === "string" ? source : source?.name);
  const sourceHref = typeof source === "object" && source ? absoluteUrl(source.href) : "";
  const recordDay = recordDate ? formatHumanDate(recordDate, { lang }) : "";
  // `retrievedText` is a day the page already wrote in words for the reader.
  const retrievedDay = (retrievedDate ? formatHumanDate(retrievedDate, { lang }) : "") || clean(retrievedText);
  const releaseLabel = clean(release);
  const parts = [
    title ? `${title.replace(/[.\s]+$/, "")}.` : "",
    sourceName ? t("cite_text_source", { source: sourceHref ? `${sourceName} (${sourceHref})` : sourceName }) : "",
    recordDay ? t("cite_text_record_date", { date: recordDay }) : "",
    releaseLabel ? t("cite_text_release", { release: releaseLabel }) : "",
    retrievedDay ? t("cite_text_retrieved", { date: retrievedDay }) : "",
    absoluteUrl(url),
  ];
  return parts.filter(Boolean).join(" ");
}

/**
 * Link to this page's own as-of read. `canNarrow` is the caller's answer from
 * `asOfFilterCanNarrow` (site/civic_time_ledger.mjs), the check the page's
 * as-of panel already uses; without it there is no link.
 */
export function citeAsOfHref({ path = null, canNarrow = false } = {}) {
  const base = clean(path);
  if (canNarrow !== true || !base || !base.startsWith("/") || base.startsWith("//")) return null;
  return `${asOfHref(base, null)}#${CITE_AS_OF_TARGET}`;
}

function receiptDownload(receipt) {
  const json = researchReplayReceiptJson(receipt);
  if (!json) return null;
  return {
    name: `${receipt.dataset.dataset_id}-${String(receipt.query_digest).slice(0, 12)}.json`,
    href: `data:application/json;charset=utf-8,${encodeURIComponent(json)}`,
  };
}

/**
 * The row. `citation` is the text from `buildCitationText`; `receipt` a query
 * receipt or null; `asOfHrefValue` a same-page as-of link or null;
 * `secondaryHtml` the page's existing Copy link / Print / JSON / XLSX markup.
 */
export function renderCiteOrReproduceRow({
  citation = "",
  receipt = null,
  asOfHrefValue = null,
  secondaryHtml = "",
  headingId = "cite-reproduce-heading",
  headingTag = "h2",
  extraClass = "",
  translate,
  escape = defaultEscape,
} = {}) {
  const t = translator(translate);
  const text = clean(citation);
  if (!text) return "";
  const tag = /^h[2-4]$/.test(headingTag) ? headingTag : "h2";
  const controls = [
    `<button type="button" class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="citation" data-citation="${escape(text)}" data-cite-copied="${escape(t("cite_copied"))}" data-i18n="cite_copy_citation">${escape(t("cite_copy_citation"))}</button>`,
  ];
  const download = receipt ? receiptDownload(receipt) : null;
  if (download) {
    controls.push(`<a class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="query" download="${escape(download.name)}" href="${escape(download.href)}" data-i18n="cite_download_query">${escape(t("cite_download_query"))}</a>`);
  }
  if (asOfHrefValue) {
    controls.push(`<a class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="as-of" href="${escape(asOfHrefValue)}" data-i18n="cite_view_as_of">${escape(t("cite_view_as_of"))}</a>`);
  }
  const secondary = clean(secondaryHtml)
    ? `<div class="cite-reproduce-secondary" data-cite-secondary="1">${String(secondaryHtml).trim()}</div>`
    : "";
  const classes = ["cite-reproduce", extraClass].filter(Boolean).join(" ");
  return `<section class="${escape(classes)}" ${CITE_OR_REPRODUCE_ATTR}="1" data-export-class="object_actions" aria-labelledby="${escape(headingId)}">` +
    `<${tag} id="${escape(headingId)}" class="cite-reproduce-title" data-i18n="cite_reproduce_title">${escape(t("cite_reproduce_title"))}</${tag}>` +
    `<div class="cite-reproduce-controls">${controls.join("")}</div>` +
    secondary +
    `<p class="cite-reproduce-status" role="status" aria-live="polite" data-cite-status="1"></p>` +
    `</section>`;
}

/** Convenience: build the citation and the row from one record or list description. */
export function renderCiteOrReproduce({
  name,
  source,
  release,
  recordDate,
  retrievedDate,
  retrievedText,
  url,
  lang = "en",
  receipt = null,
  asOfHrefValue = null,
  secondaryHtml = "",
  headingId,
  headingTag,
  extraClass,
  translate,
  escape,
} = {}) {
  const citation = buildCitationText({ name, source, release, recordDate, retrievedDate, retrievedText, url, lang, translate });
  return renderCiteOrReproduceRow({
    citation, receipt, asOfHrefValue, secondaryHtml, headingId, headingTag, extraClass, translate, escape,
  });
}

function csvCell(value) {
  let text = String(value ?? "");
  const first = text.charAt(0);
  if (first === "=" || first === "+" || first === "-" || first === "@" || first === "\t" || first === "\r") {
    text = `'${text}`;
  }
  if (text.includes('"') || text.includes(",") || text.includes("\n") || text.includes("\r")) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function normalizeSourceRow(entry) {
  return {
    publisher: clean(entry?.publisher || ""),
    record: clean(entry?.record || entry?.source || ""),
    address: absoluteUrl(entry?.address || entry?.url || ""),
    date_read: clean(entry?.date_read || entry?.read_on || ""),
  };
}

/** Format official source metadata as CSV with columns: publisher, record, address, date read. */
export function formatSourcesCsv(sources = []) {
  const rows = (Array.isArray(sources) ? sources : []).map(normalizeSourceRow);
  const lines = ["publisher,record,address,date read"];
  for (const item of rows) {
    lines.push([item.publisher, item.record, item.address, item.date_read].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

/** Format official source metadata as JSON rows with publisher, record, address, and date_read. */
export function formatSourcesJson(sources = []) {
  const rows = (Array.isArray(sources) ? sources : []).map(normalizeSourceRow);
  return `${JSON.stringify({ sources: rows }, null, 2)}\n`;
}

/**
 * Citation string for lead and case pages:
 * CityScroll, <title sentence>, read on <date>, <dated address>.
 */
export function buildLeadCitationText({ title = "", readDate = null, datedUrl = "", lang = "en" } = {}) {
  const cleanedTitle = clean(title).replace(/[.\s]+$/, "");
  const readDay = readDate ? formatHumanDate(readDate, { lang }) : "";
  const resolvedUrl = absoluteUrl(datedUrl);
  const parts = [
    "CityScroll",
    cleanedTitle,
    readDay ? `read on ${readDay}` : "",
    resolvedUrl,
  ];
  return parts.filter(Boolean).join(", ");
}

function safeDownloadStem(value) {
  const raw = clean(value).toLowerCase();
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const code = raw.charCodeAt(i);
    const ok = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || ch === "-" || ch === "_";
    out += ok ? ch : "-";
  }
  return out || "cityscroll";
}

/**
 * Extended cite row for lead and case pages:
 * Copy link (plain), Copy dated link, Copy citation (with dated address),
 * Sources as CSV and JSON, plus the one-line dated-link guarantee.
 */
export function renderLeadCiteOrReproduce({
  title = "",
  plainUrl = "",
  datedUrl = "",
  readDate = null,
  sources = [],
  cardSvgHref = "",
  downloadStem = "lead",
  lang = "en",
  headingId = "cite-reproduce-heading",
  headingTag = "h2",
  extraClass = "",
  translate,
  escape = defaultEscape,
} = {}) {
  const t = translator(translate);
  const plain = absoluteUrl(plainUrl);
  const dated = absoluteUrl(datedUrl) || plain;
  const citation = buildLeadCitationText({ title, readDate, datedUrl: dated, lang });
  if (!citation) return "";
  const tag = /^h[2-4]$/.test(headingTag) ? headingTag : "h2";
  const stem = safeDownloadStem(downloadStem);
  const controls = [];
  if (plain) {
    controls.push(`<button type="button" class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="plain-link" data-copy-text="${escape(plain)}" data-cite-copied="${escape(t("cite_link_copied"))}" data-i18n="cite_copy_link">${escape(t("cite_copy_link"))}</button>`);
  }
  if (dated) {
    controls.push(`<button type="button" class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="dated-link" data-copy-text="${escape(dated)}" data-cite-copied="${escape(t("cite_dated_link_copied"))}" data-i18n="cite_copy_dated_link">${escape(t("cite_copy_dated_link"))}</button>`);
  }
  controls.push(`<button type="button" class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="citation" data-citation="${escape(citation)}" data-cite-copied="${escape(t("cite_copied"))}" data-i18n="cite_copy_citation">${escape(t("cite_copy_citation"))}</button>`);
  if (Array.isArray(sources) && sources.length) {
    const csvHref = `data:text/csv;charset=utf-8,${encodeURIComponent(formatSourcesCsv(sources))}`;
    const jsonHref = `data:application/json;charset=utf-8,${encodeURIComponent(formatSourcesJson(sources))}`;
    controls.push(`<a class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="sources-csv" download="${escape(`${stem}-sources.csv`)}" href="${escape(csvHref)}" data-i18n="cite_sources_csv">${escape(t("cite_sources_csv"))}</a>`);
    controls.push(`<a class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="sources-json" download="${escape(`${stem}-sources.json`)}" href="${escape(jsonHref)}" data-i18n="cite_sources_json">${escape(t("cite_sources_json"))}</a>`);
  }
  const cleanCardHref = clean(cardSvgHref);
  if (cleanCardHref) {
    controls.push(`<a class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="card-svg" download="${escape(`${stem}-card.svg`)}" href="${escape(cleanCardHref)}" data-i18n="cite_download_card_svg">${escape(t("cite_download_card_svg"))}</a>`);
    controls.push(`<button type="button" class="act cite-reproduce-control" ${CITE_CONTROL_ATTR}="card-png" data-card-svg-href="${escape(cleanCardHref)}" data-card-filename="${escape(`${stem}-card.png`)}" data-cite-copied="${escape(t("cite_card_png_downloaded"))}" data-i18n="cite_download_card_png">${escape(t("cite_download_card_png"))}</button>`);
  }
  const classes = ["cite-reproduce", extraClass].filter(Boolean).join(" ");
  return `<section class="${escape(classes)}" ${CITE_OR_REPRODUCE_ATTR}="1" data-export-class="object_actions" aria-labelledby="${escape(headingId)}">` +
    `<${tag} id="${escape(headingId)}" class="cite-reproduce-title" data-i18n="cite_reproduce_title">${escape(t("cite_reproduce_title"))}</${tag}>` +
    `<div class="cite-reproduce-controls">${controls.join("")}</div>` +
    `<p class="cite-reproduce-guarantee" data-cite-guarantee="1">${escape(t("cite_dated_guarantee"))}</p>` +
    `<p class="cite-reproduce-status" role="status" aria-live="polite" data-cite-status="1"></p>` +
    `</section>`;
}
