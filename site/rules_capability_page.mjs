// Rules list at /browse/rules/ as a thin server-rendered projection.
//
// One deterministic pipeline: a query becomes a state, the state selects one
// `rules.browse@1` execution over the committed Rules read model, and that single
// result feeds the HTML document, the semantic XML view and the parity checks.
// The module makes no browser request and ships no script of its own: the
// keyword, agency and stage controls are plain links and a GET form.

import { executeRulesBrowse, RULES_BROWSE_CAPABILITY_REFERENCE, RULES_BROWSE_LIMITS, RULES_BROWSE_STAGES, RULES_BROWSE_STAGE_LABELS, rulesBrowseProvider } from "../capabilities/rules.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";

export const RULES_PAGE_SCHEMA = "cityscroll.rules_capability_page.v1";
export const RULES_PAGE_ROUTE = "/browse/rules/";
export const RULES_PAGE_CAPABILITY = RULES_BROWSE_CAPABILITY_REFERENCE;
export const RULES_PAGE_LIMIT = RULES_BROWSE_LIMITS.default;
const RULES_MODEL_PATH = "/data/rules_domain_observations.json";
const RULES_LANE_PATH = "/data/rules_semantic_lane.json";
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const clean = (value, max = 240) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

/** `2026-11-28` as `Nov 28, 2026`; anything that is not a day is dropped. */
export function rulesDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${MONTHS[month - 1]} ${day}, ${match[1]}`;
}

// ---------------------------------------------------------------------------
// Query state

/** The query becomes the capability input; anything unrecognised is dropped. */
export function parseRulesQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || ""));
  const stage = clean(params.get("stage"), 40);
  return {
    q: clean(params.get("q")),
    agency: clean(params.get("agency")),
    stage: RULES_BROWSE_STAGES.includes(stage) ? stage : "",
    cursor: clean(params.get("cursor"), RULES_BROWSE_LIMITS.cursorMaximumLength),
  };
}

export function rulesHref(state, { set = {}, drop = [] } = {}) {
  const next = { ...state, ...set };
  for (const key of drop) next[key] = "";
  const params = new URLSearchParams();
  for (const key of ["q", "agency", "stage", "cursor"]) if (next[key]) params.set(key, next[key]);
  const query = params.toString();
  return `${RULES_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}

export function rulesCapabilityInput(state) {
  return {
    ...(state.q ? { query: state.q } : {}),
    ...(state.agency ? { agency: state.agency } : {}),
    ...(state.stage ? { stage: state.stage } : {}),
    ...(state.cursor ? { cursor: state.cursor } : {}),
  };
}

// ---------------------------------------------------------------------------
// Read

/**
 * Run `rules.browse@1` for a state over the committed Rules read model. A cursor
 * the model no longer honours answers with the first page rather than an error.
 */
export async function loadRulesPage(state, { readAsset } = {}) {
  const provider = rulesBrowseProvider(async () => {
    const response = await readAsset(RULES_MODEL_PATH);
    if (!response?.ok) throw new Error(`rules read model ${response?.status}`);
    const model = await response.json();
    // The reviewed related-language pilot is optional: without it the keyword list stands alone.
    let semanticLane = null;
    try {
      const lane = await readAsset(RULES_LANE_PATH);
      semanticLane = lane?.ok ? await lane.json() : null;
    } catch { semanticLane = null; }
    return semanticLane ? { ...model, semantic_lane: semanticLane } : model;
  });
  try {
    return { state, result: await executeRulesBrowse(provider, rulesCapabilityInput(state)) };
  } catch (error) {
    if (!state.cursor || !(error instanceof TypeError)) throw error;
    const first = { ...state, cursor: "" };
    return { state: first, result: await executeRulesBrowse(provider, rulesCapabilityInput(first)) };
  }
}

// ---------------------------------------------------------------------------
// Render

const STAGE_TONE = Object.freeze({ proposal: "", public_process: "", adoption: "success", effective: "success", other: "" });

/** One rule notice as the shared record card: its stage and the boroughs it affects are its facts. */
export function ruleRecordCard(row) {
  const places = Array.isArray(row.places) ? row.places.filter(Boolean) : [];
  return recordCardData({
    id: row.id,
    kind: "rule",
    kindLabel: "Rule",
    agency: row.agency,
    deadline: recordCardDeadline(row.published_on, { label: "Published", mode: "none" }),
    title: row.display_title,
    href: row.notice_href,
    facts: [row.stage_label, places.length ? { text: `Affects ${places.join(", ")}`, className: "cap-places" } : ""],
    primary: row.notice_href ? { label: "Read the notice", href: row.notice_href } : null,
  });
}

function renderRow(row) {
  return renderRecordCardHTML(ruleRecordCard(row), {
    esc,
    heading: "h2", headingClassName: "cap-row-title",
    className: `cap-row${STAGE_TONE[row.stage] ? ` record-card-stage-${STAGE_TONE[row.stage]}` : ""}`,
    idAttribute: false,
    attributes: ` data-id="${esc(row.id)}" data-stage="${esc(row.stage)}"`,
  });
}

function renderStageBar(state, result) {
  const counts = result.stage_counts || {};
  const link = (label, stage, count, current) => `<a class="cap-hub-tab" href="${esc(rulesHref(state, { set: { stage }, drop: ["cursor"] }))}"${current ? ' aria-current="page"' : ""}>${esc(label)} <span class="cap-tab-count">${esc(Number(count).toLocaleString("en-US"))}</span></a>`;
  const items = [link("All stages", "", counts.all ?? 0, !state.stage)];
  for (const stage of RULES_BROWSE_STAGES) {
    // A stage with no notices in this selection is not a choice worth offering.
    if (!counts[stage] && state.stage !== stage) continue;
    items.push(link(RULES_BROWSE_STAGE_LABELS[stage], stage, counts[stage] ?? 0, state.stage === stage));
  }
  return `<nav class="cap-hub-tabs cap-stage-bar" aria-label="Rulemaking stage">${items.join("")}</nav>`;
}

function renderFilterForm(state, result) {
  const names = (result.agencies || []).map((agency) => agency.name);
  const extra = state.agency && !names.includes(state.agency) ? [state.agency] : [];
  const options = [`<option value="">All agencies</option>`, ...[...extra, ...names].map((name) => `<option${name === state.agency ? " selected" : ""}>${esc(name)}</option>`)].join("");
  return `<form class="cap-filter-bar cap-contracts-form" method="get" action="${RULES_PAGE_ROUTE}" role="search" aria-label="Filter rules">${state.stage ? `<input type="hidden" name="stage" value="${esc(state.stage)}">` : ""}<div class="cap-filter-grid"><div class="cap-field cap-field-wide"><label for="rules-q">Keyword</label><input id="rules-q" type="search" name="q" value="${esc(state.q)}" placeholder="sidewalk, fees, vending"></div><div class="cap-field cap-field-long"><label for="rules-agency">Agency</label><select id="rules-agency" name="agency">${options}</select></div><div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div></div></form>`;
}

function renderChips(state) {
  const chips = [
    state.q ? { label: `Keyword: ${state.q}`, href: rulesHref(state, { drop: ["q", "cursor"] }) } : null,
    state.agency ? { label: `Agency: ${state.agency}`, href: rulesHref(state, { drop: ["agency", "cursor"] }) } : null,
  ].filter(Boolean);
  if (!chips.length) return "";
  const items = chips.map((chip) => `<li><a class="cap-chip" href="${esc(chip.href)}" aria-label="${esc(`Remove filter: ${chip.label}`)}">${esc(chip.label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`).join("");
  const clear = chips.length > 1 ? `<li><a class="cap-chip cap-chip-clear" href="${esc(rulesHref(state, { drop: ["q", "agency", "cursor"] }))}">Clear all filters</a></li>` : "";
  return `<ul class="cap-chip-row" aria-label="Active filters">${items}${clear}</ul>`;
}

function renderEmpty(state, result) {
  if (result.availability === "unavailable") {
    return `<section class="cap-empty" aria-labelledby="rules-empty-title" data-empty-reason="unavailable"><h2 id="rules-empty-title">Rules could not be read</h2><p>The list is not available right now. <a href="${esc(rulesHref(state))}">Reload this page</a>.</p></section>`;
  }
  const removals = [
    state.q ? `<li><a href="${esc(rulesHref(state, { drop: ["q", "cursor"] }))}">Remove keyword ${esc(state.q)}</a></li>` : "",
    state.agency ? `<li><a href="${esc(rulesHref(state, { drop: ["agency", "cursor"] }))}">Remove agency ${esc(state.agency)}</a></li>` : "",
    state.stage ? `<li><a href="${esc(rulesHref(state, { drop: ["stage", "cursor"] }))}">Show all stages</a></li>` : "",
  ].join("");
  return `<section class="cap-empty" aria-labelledby="rules-empty-title" data-empty-reason="no-match"><h2 id="rules-empty-title">No rule notices match this selection</h2><p>No notice in the current list matches every filter shown above.</p>${removals ? `<ul class="cap-empty-links">${removals}</ul>` : ""}</section>`;
}

function renderRelatedLanguage(result) {
  const related = result.related_language;
  if (!related?.candidates?.length) return "";
  const cards = related.candidates.map((row) => {
    return renderRecordCardHTML(ruleRecordCard(row), {
      esc,
      heading: "h3", headingClassName: "cap-row-title",
      className: "cap-row",
      idAttribute: false,
      attributes: ` data-id="${esc(row.id)}" data-record-type="rule"`,
      slots: { afterFacts: `<blockquote class="cap-passage" lang="en" translate="no">${esc(row.source_passage)}</blockquote>` },
    });
  }).join("");
  return `<section class="rules-semantic-lane" data-rules-semantic-lane="matched" aria-labelledby="rules-related-title"><h2 id="rules-related-title">Related to your search</h2><ul class="cap-list">${cards}</ul></section>`;
}

function renderPagination(state, result) {
  const page = result.pagination;
  if (!page) return "";
  const links = [];
  if (page.previous_cursor) links.push(`<a href="${esc(rulesHref(state, { set: { cursor: page.previous_cursor } }))}" rel="prev">Previous ${RULES_PAGE_LIMIT}</a>`);
  if (page.next_cursor) links.push(`<a href="${esc(rulesHref(state, { set: { cursor: page.next_cursor } }))}" rel="next">Next ${RULES_PAGE_LIMIT}</a>`);
  return links.length ? `<nav class="cap-pagination" aria-label="More rules">${links.join("")}</nav>` : "";
}

function renderCount(result) {
  if (!result.total_matches) return "";
  const total = result.total_matches.toLocaleString("en-US");
  const page = result.pagination;
  const range = result.total_matches > page.returned && page.returned
    ? `Showing ${page.offset + 1}–${page.offset + page.returned} of ${total} rule notices`
    : `${total} rule ${result.total_matches === 1 ? "notice" : "notices"}`;
  return `<p class="cap-result-count" role="status">${esc(range)}</p>`;
}

/** The whole document for one `rules.browse@1` result. */
export function renderRulesCapabilityPage(result, opts = {}) {
  const state = opts.state || parseRulesQuery("");
  const rows = Array.isArray(result.results) ? result.results : [];
  const href = rulesHref(state);
  const xmlHref = `${href}${href.includes("?") ? "&" : "?"}format=xml`;
  const asOf = rulesDay(result.freshness?.as_of);
  const provenance = `<p class="cap-provenance">City Record Agency Rules${asOf ? `, read ${esc(asOf)}` : ""}.</p>`;
  const body = `<link rel="stylesheet" href="${esc(`${opts.assetPrefix || "/"}contracts-capability.css`)}"><header class="cap-header"><div><h1>Rules</h1><p class="cap-subtitle">Agency rulemaking notices from the City Record, newest first.</p></div></header><div data-rules-region data-browse-facet="rules">${result.availability === "unavailable" ? "" : `${renderStageBar(state, result)}${renderFilterForm(state, result)}${renderChips(state)}${renderCount(result)}`}${rows.length ? `<ul class="cap-list" data-rules-list>${rows.map(renderRow).join("")}</ul>` : renderEmpty(state, result)}${renderRelatedLanguage(result)}${renderPagination(state, result)}${provenance}</div>`;
  return renderCapabilityPageShell({
    route: RULES_PAGE_ROUTE,
    title: "Rules",
    description: "New York City agency rulemaking notices: proposals, public hearings and adoptions, newest first.",
    capabilityRef: RULES_PAGE_CAPABILITY,
    activeNav: "browse",
    activeTab: "rules",
    tabCounts: result.availability === "unavailable" ? null : { rules: result.coverage?.row_count },
    canonicalHref: `https://cityscroll.org${RULES_PAGE_ROUTE}`,
    currentHref: href,
    xmlHref,
    externalReturn: opts.externalReturn || null,
    externalBridge: opts.externalBridge || null,
    bodyHtml: body,
    assetPrefix: opts.assetPrefix || "/",
  });
}

/** The semantic XML view of the same result the document renders. */
export function renderRulesCapabilityXml(result, { state } = {}) {
  return serializeCapabilityXml(RULES_PAGE_CAPABILITY, result, {
    route: state ? rulesHref(state) : RULES_PAGE_ROUTE,
    generatedAt: result.freshness?.as_of || null,
  });
}
