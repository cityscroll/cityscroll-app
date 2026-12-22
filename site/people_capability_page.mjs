// People & organizations directory at /browse/people/ as a thin server-rendered
// capability projection (`organizations.browse@1`), matching the fast unified
// layout of /browse/rules/ and /browse/exams/ (~18 KB HTML vs 1.97 MB legacy).
//
// Zero client-side JS required: keyword and kind filters are plain links and a
// GET form, and `?format=xml` emits the exact same result as semantic XML.

import {
  executeOrganizationsBrowse,
  ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE,
  ORGANIZATIONS_BROWSE_LIMITS,
  ORGANIZATIONS_BROWSE_PROVIDER_ID,
  PEOPLE_ORGANIZATION_ROW_KINDS,
} from "../capabilities/people_organizations.mjs";
import { organizationsBrowseFromModel } from "../capabilities/people_organizations_provider.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";

export const PEOPLE_PAGE_SCHEMA = "cityscroll.people_capability_page.v1";
export const PEOPLE_PAGE_ROUTE = "/browse/people/";
export const PEOPLE_PAGE_CAPABILITY = ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE;
export const PEOPLE_PAGE_LIMIT = ORGANIZATIONS_BROWSE_LIMITS.default;
const PEOPLE_MODEL_PATH = "/data/people_organizations_read_model.json";
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const KIND_LABELS = Object.freeze({
  "community-board": "Community boards",
  agency: "Agencies",
  official: "Officials",
  committee: "Committees",
  vendor: "Vendors",
  "exact-person-appointment": "Appointments",
  "community-board-person": "Board members",
  "community-board-committee": "Board committees",
  "notice-only-hire": "Hires",
});

/**
 * Default landing kinds prioritize connected civic hubs over unjoined
 * staffing notices and repeated historical Council term rows; those secondary
 * kinds remain directly selectable through their own kind tabs or keyword search.
 */
export const PEOPLE_HUB_DEFAULT_KINDS = Object.freeze(new Set([
  "community-board",
  "agency",
  "official",
  "committee",
  "vendor",
  "community-board-person",
  "community-board-committee",
]));

const clean = (value, max = 240) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

export function peopleDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${MONTHS[month - 1]} ${day}, ${match[1]}`;
}

export function parsePeopleQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || ""));
  const kind = clean(params.get("kind"), 80);
  const ui = clean(params.get("ui"), 20);
  return {
    q: clean(params.get("q"), ORGANIZATIONS_BROWSE_LIMITS.queryMaximumLength),
    kind: PEOPLE_ORGANIZATION_ROW_KINDS.includes(kind) ? kind : "",
    cursor: clean(params.get("cursor"), ORGANIZATIONS_BROWSE_LIMITS.cursorMaximumLength),
    ui: ui === "cap" ? "cap" : "",
  };
}

export function peopleHref(state, { set = {}, drop = [] } = {}) {
  const next = { ...state, ...set };
  for (const key of drop) next[key] = "";
  const params = new URLSearchParams();
  for (const key of ["q", "kind", "cursor", "ui"]) if (next[key]) params.set(key, next[key]);
  const query = params.toString();
  return `${PEOPLE_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}

export function peopleCapabilityInput(state) {
  return {
    ...(state.q ? { query: state.q } : {}),
    ...(state.kind ? { kind: state.kind } : {}),
    ...(state.cursor ? { cursor: state.cursor } : {}),
    limit: Number.isInteger(state.limit) ? state.limit : PEOPLE_PAGE_LIMIT,
  };
}

/**
 * Run organizations.browse@1 against an already loaded published model.
 * Callers that cannot reach the HTTP adapter use the same provider as
 * /browse/people/, including its page size when they pass one.
 */
export async function browseLoadedOrganizations(model, { kind = "", query = "", cursor = "", limit = 100 } = {}) {
  const loaded = await loadPeoplePage(
    { kind, q: query, cursor, limit },
    { readAsset: async () => Response.json(model) },
  );
  return loaded.result;
}

/** Natural order so "Community Board 2" precedes "Community Board 10". */
export function compareCommunityBoardLabels(left, right) {
  return String(left ?? "").localeCompare(String(right ?? ""), undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Reorder community-board rows among themselves. Other kinds keep their
 * positions so kind grouping and pagination cursors stay stable.
 */
export function orderCommunityBoardsNaturally(rows) {
  const boards = rows
    .filter((row) => row?.kind === "community-board")
    .sort((left, right) => {
      const byLabel = compareCommunityBoardLabels(left?.label, right?.label);
      if (byLabel !== 0) return byLabel;
      return String(left?.id ?? "").localeCompare(String(right?.id ?? ""));
    });
  let index = 0;
  return rows.map((row) => (row?.kind === "community-board" ? boards[index++] : row));
}

function summarizeKinds(model) {
  const counts = { all: 0, hubs: 0 };
  const rows = Array.isArray(model?.rows) ? model.rows : [];
  counts.all = rows.length;
  for (const row of rows) {
    if (!row?.kind) continue;
    counts[row.kind] = (counts[row.kind] || 0) + 1;
    if (PEOPLE_HUB_DEFAULT_KINDS.has(row.kind)) counts.hubs += 1;
  }
  return counts;
}

export async function loadPeoplePage(state, { readAsset } = {}) {
  let kindCounts = { all: 0, hubs: 0 };
  let modelGeneratedAt = null;
  const hubDefaultOnly = !state.kind && !state.q;
  const provider = {
    capabilityReference: ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE,
    providerId: ORGANIZATIONS_BROWSE_PROVIDER_ID,
    execute: async (input) => {
      const response = await readAsset(PEOPLE_MODEL_PATH);
      if (!response?.ok) throw new Error(`people read model ${response?.status}`);
      const model = await response.json();
      kindCounts = summarizeKinds(model);
      modelGeneratedAt = model?.generated_at || null;
      const scopedRows = hubDefaultOnly && Array.isArray(model?.rows)
        ? model.rows.filter((row) => PEOPLE_HUB_DEFAULT_KINDS.has(row?.kind))
        : model?.rows;
      const effectiveModel = Array.isArray(scopedRows)
        ? { ...model, rows: orderCommunityBoardsNaturally(scopedRows) }
        : model;
      return organizationsBrowseFromModel(effectiveModel, input);
    },
  };
  try {
    const result = await executeOrganizationsBrowse(provider, peopleCapabilityInput(state));
    return { state, result, kindCounts, generatedAt: modelGeneratedAt || result?.freshness?.as_of || null };
  } catch (error) {
    if (!state.cursor || !(error instanceof TypeError)) throw error;
    const first = { ...state, cursor: "" };
    const result = await executeOrganizationsBrowse(provider, peopleCapabilityInput(first));
    return { state: first, result, kindCounts, generatedAt: modelGeneratedAt || result?.freshness?.as_of || null };
  }
}

function renderKindBar(state, kindCounts) {
  const link = (label, kind, count, current) =>
    `<a class="cap-hub-tab" href="${esc(peopleHref(state, { set: { kind }, drop: ["cursor"] }))}"${current ? ' aria-current="page"' : ""}>${esc(label)} <span class="cap-tab-count">${esc(Number(count).toLocaleString("en-US"))}</span></a>`;
  const defaultCount = kindCounts.hubs ?? kindCounts.all ?? 0;
  const items = [link("Organizations & people", "", defaultCount, !state.kind)];
  for (const kind of Object.keys(KIND_LABELS)) {
    const count = kindCounts[kind] || 0;
    if (!count && state.kind !== kind) continue;
    items.push(link(KIND_LABELS[kind], kind, count, state.kind === kind));
  }
  return `<nav class="cap-hub-tabs cap-stage-bar" aria-label="Organization or person type">${items.join("")}</nav>`;
}

function renderFilterForm(state) {
  return `<form class="cap-filter-bar cap-contracts-form" method="get" action="${PEOPLE_PAGE_ROUTE}" role="search" aria-label="Filter people and agencies">${state.kind ? `<input type="hidden" name="kind" value="${esc(state.kind)}">` : ""}${state.ui ? `<input type="hidden" name="ui" value="${esc(state.ui)}">` : ""}<div class="cap-filter-grid"><div class="cap-field cap-field-wide"><label for="people-q">Keyword</label><input id="people-q" type="search" name="q" value="${esc(state.q)}" placeholder="parks, Manhattan CB 4, council, vendor"></div><div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div></div></form>`;
}

function renderChips(state) {
  const chips = [
    state.q ? { label: `Keyword: ${state.q}`, href: peopleHref(state, { drop: ["q", "cursor"] }) } : null,
    state.kind ? { label: `Type: ${KIND_LABELS[state.kind] || state.kind}`, href: peopleHref(state, { drop: ["kind", "cursor"] }) } : null,
  ].filter(Boolean);
  if (!chips.length) return "";
  const items = chips.map((chip) => `<li><a class="cap-chip" href="${esc(chip.href)}" aria-label="${esc(`Remove filter: ${chip.label}`)}">${esc(chip.label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`).join("");
  const clear = chips.length > 1 ? `<li><a class="cap-chip cap-chip-clear" href="${esc(peopleHref(state, { drop: ["q", "kind", "cursor"] }))}">Clear all filters</a></li>` : "";
  return `<ul class="cap-chip-row" aria-label="Active filters">${items}${clear}</ul>`;
}

function renderRow(row) {
  const label = row.label || row.name || row.id;
  const href = typeof row.href === "string" && row.href.startsWith("/") ? row.href : "";
  const titleHtml = href ? `<a href="${esc(href)}">${esc(label)}</a>` : esc(label);
  const kindLabel = KIND_LABELS[row.kind] || row.institution_label || row.kind || "";
  const connectionSignals = [];
  if (Number.isInteger(row.award_count) && row.award_count > 0) {
    connectionSignals.push(`${row.award_count.toLocaleString("en-US")} award${row.award_count === 1 ? "" : "s"}`);
  }
  if (Number.isInteger(row.agency_count) && row.agency_count > 0) {
    connectionSignals.push(`${row.agency_count.toLocaleString("en-US")} agenc${row.agency_count === 1 ? "y" : "ies"}`);
  }
  if (Number.isInteger(row.member_count) && row.member_count > 0) {
    connectionSignals.push(`${row.member_count.toLocaleString("en-US")} member${row.member_count === 1 ? "" : "s"}`);
  }
  const metaParts = [
    row.borough,
    row.district ? `District ${row.district}` : "",
    ...connectionSignals,
    row.detail,
  ].filter(Boolean);
  const meta = metaParts.length ? `<p class="cap-row-meta">${esc(metaParts.join(" · "))}</p>` : "";
  return `<li class="cap-row" data-id="${esc(row.id)}" data-kind="${esc(row.kind || "")}"><div class="cap-row-main"><h2 class="cap-row-title">${titleHtml}</h2>${meta}</div><div class="cap-row-aside">${kindLabel ? `<span class="cap-signal">${esc(kindLabel)}</span>` : ""}</div></li>`;
}

function renderCount(result) {
  if (!result?.total_matches) return "";
  const total = result.total_matches.toLocaleString("en-US");
  const noun = result.total_matches === 1 ? "person or organization" : "people and organizations";
  const shown = result.pagination?.returned || 0;
  const text = result.total_matches > PEOPLE_PAGE_LIMIT && shown
    ? `Showing ${shown} of ${total} ${noun}`
    : `${total} ${noun}`;
  return `<p class="cap-result-count" role="status">${esc(text)}</p>`;
}

function renderPagination(state, result) {
  const next = result?.pagination?.next_cursor;
  const links = [];
  if (state.cursor) links.push(`<a href="${esc(peopleHref(state, { drop: ["cursor"] }))}" rel="prev">Back to first ${PEOPLE_PAGE_LIMIT}</a>`);
  if (next) links.push(`<a href="${esc(peopleHref(state, { set: { cursor: next } }))}" rel="next">Next ${PEOPLE_PAGE_LIMIT}</a>`);
  return links.length ? `<nav class="cap-pagination" aria-label="More people and organizations">${links.join("")}</nav>` : "";
}

function renderEmpty(state, result) {
  if (result?.availability === "unavailable") {
    return `<section class="cap-empty" aria-labelledby="people-empty-title" data-empty-reason="unavailable"><h2 id="people-empty-title">People and organizations could not be read</h2><p>The directory is not available right now. <a href="${esc(peopleHref(state))}">Reload this page</a>.</p></section>`;
  }
  const removals = [
    state.q ? `<li><a href="${esc(peopleHref(state, { drop: ["q", "cursor"] }))}">Remove keyword ${esc(state.q)}</a></li>` : "",
    state.kind ? `<li><a href="${esc(peopleHref(state, { drop: ["kind", "cursor"] }))}">Show all types</a></li>` : "",
  ].join("");
  return `<section class="cap-empty" aria-labelledby="people-empty-title" data-empty-reason="no-match"><h2 id="people-empty-title">No people or organizations match this selection</h2><p>Try a broader keyword or clear a filter.</p>${removals ? `<ul class="cap-empty-links">${removals}</ul>` : ""}</section>`;
}

export function renderPeopleCapabilityPage(result, { state, kindCounts = { all: 0 }, generatedAt = null, externalReturn = null, externalBridge = null, assetPrefix = "/" } = {}) {
  const rows = Array.isArray(result?.results) ? result.results : [];
  const href = peopleHref(state);
  const xmlHref = `${href}${href.includes("?") ? "&" : "?"}format=xml`;
  const asOf = peopleDay(generatedAt || result?.freshness?.as_of);
  const provenance = `<p class="cap-provenance">NYC agencies, community boards, City Council, committees, officials and vendors${asOf ? `, updated ${esc(asOf)}` : ""}.</p>`;
  const body = `<link rel="stylesheet" href="${esc(`${assetPrefix}contracts-capability.css`)}"><header class="cap-header"><div><h1>People &amp; agencies</h1><p class="cap-subtitle">Community boards, NYC agencies, officials, committees and vendors — searchable in one fast directory.</p></div></header><div data-people-region data-browse-facet="people" data-browse-surface="people-organizations">${result?.availability === "unavailable" ? "" : `${renderKindBar(state, kindCounts)}${renderFilterForm(state)}${renderChips(state)}${renderCount(result)}`}${rows.length ? `<ul class="cap-list" data-people-list>${rows.map(renderRow).join("")}</ul>` : renderEmpty(state, result)}${renderPagination(state, result)}${provenance}</div>`;
  return renderCapabilityPageShell({
    route: PEOPLE_PAGE_ROUTE,
    title: "People & agencies",
    description: "Search NYC agencies, community boards, City Council members, committees and vendors.",
    capabilityRef: PEOPLE_PAGE_CAPABILITY,
    activeNav: "browse",
    activeTab: "people",
    tabCounts: kindCounts.all ? { people: kindCounts.all } : null,
    canonicalHref: `https://cityscroll.org${PEOPLE_PAGE_ROUTE}`,
    currentHref: href,
    xmlHref,
    externalReturn,
    externalBridge,
    bodyHtml: body,
    assetPrefix,
  });
}

export function renderPeopleCapabilityXml(result, { state } = {}) {
  return serializeCapabilityXml(PEOPLE_PAGE_CAPABILITY, result, {
    route: state ? peopleHref(state) : PEOPLE_PAGE_ROUTE,
    generatedAt: result?.freshness?.as_of || null,
  });
}
