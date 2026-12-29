// Land-use & zoning applications at /browse/zoning/ (and /browse/land/) as a
// thin server-rendered capability projection (`land.projects.browse@1`),
// matching /browse/rules/ and /browse/exams/ (~20 KB HTML vs 442 KB legacy SPA,
// zero nested scrollboxes, projects immediately visible above the fold).

import { LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE, LAND_PROJECTS_BROWSE_LIMITS } from "../capabilities/land_projects.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";

import { landProjectHref } from "./land_project_route.mjs";
import { landListFacts } from "./land_stage_phrase.mjs";
export const LAND_PAGE_SCHEMA = "cityscroll.land_capability_page.v1";
export const LAND_PAGE_ROUTE = "/browse/zoning/";
export const LAND_PAGE_CAPABILITY = LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE;
export const LAND_PAGE_LIMIT = LAND_PROJECTS_BROWSE_LIMITS.default;
const LAND_CATALOG_PATH = "/data/land_project_catalog.json";
const LAND_DEFAULT_PATH = "/data/land_default_ulurp.json";
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const BOROUGHS = Object.freeze(["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island"]);
const PROCEDURES = Object.freeze(["ULURP", "ELURP", "Non-ULURP"]);
const STATUS_BUCKETS = Object.freeze([
  Object.freeze({ id: "active", label: "Active" }),
  Object.freeze({ id: "public_review", label: "In public review" }),
  Object.freeze({ id: "noticed", label: "Noticed / Pre-cert" }),
  Object.freeze({ id: "completed", label: "Completed" }),
  Object.freeze({ id: "on_hold", label: "On hold" }),
]);

const clean = (value, max = 240) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

export function landDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${MONTHS[month - 1]} ${day}, ${match[1]}`;
}

function normalizeStatusBucket(project) {
  const pub = clean(project?.public_status, 60).toLowerCase();
  const st = clean(project?.project_status, 60).toLowerCase();
  if (pub.includes("public review")) return "public_review";
  if (pub.includes("completed") || st.includes("completed")) return "completed";
  if (st.includes("hold") || st.includes("withdrawn")) return "on_hold";
  if (pub.includes("noticed") || pub.includes("filed") || pub.includes("pre")) return "noticed";
  return "active";
}

function matchesStatusFilter(project, statusFilter) {
  if (!statusFilter) return true;
  if (statusFilter === "active") {
    const st = clean(project?.project_status, 60).toLowerCase();
    return st === "active" || normalizeStatusBucket(project) === "public_review";
  }
  return normalizeStatusBucket(project) === statusFilter;
}

export function parseLandQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || ""));
  const status = clean(params.get("status"), 40).toLowerCase();
  const borough = clean(params.get("borough"), 40);
  const procedure = clean(params.get("procedure"), 40);
  const pageRaw = Number(params.get("page") || "1");
  const ui = clean(params.get("ui"), 20);
  return {
    q: clean(params.get("q"), 200),
    status: STATUS_BUCKETS.some((b) => b.id === status) ? status : "",
    borough: BOROUGHS.includes(borough) ? borough : "",
    procedure: PROCEDURES.includes(procedure) ? procedure : "",
    page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
    ui: ui === "cap" ? "cap" : "",
  };
}

export function landHref(state, { set = {}, drop = [] } = {}) {
  const next = { ...state, ...set };
  for (const key of drop) next[key] = key === "page" ? 1 : "";
  const params = new URLSearchParams();
  for (const key of ["q", "status", "borough", "procedure", "ui"]) {
    if (next[key]) params.set(key, next[key]);
  }
  if (Number.isInteger(next.page) && next.page > 1) params.set("page", String(next.page));
  const query = params.toString();
  return `${LAND_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}

/** The step from the latest stored read replaces the one in the committed list. */
function withLatestStep(project, steps) {
  const latest = steps?.[clean(project?.project_id, 40)];
  if (!latest) return project;
  return {
    ...project,
    public_status: latest.public_status || project.public_status,
    current_milestone: latest.state === "completed" ? `${latest.title} completed` : latest.title,
    current_milestone_date: latest.day || null,
  };
}

export async function loadLandPage(state, { readAsset, readSteps = async () => null } = {}) {
  let projects = [];
  let generatedAt = null;
  try {
    const [catRes, defRes, latest] = await Promise.all([
      readAsset(LAND_CATALOG_PATH).catch(() => null),
      readAsset(LAND_DEFAULT_PATH).catch(() => null),
      readSteps().catch(() => null),
    ]);
    const cat = catRes?.ok ? await catRes.json() : null;
    const def = defRes?.ok ? await defRes.json() : null;
    generatedAt = cat?.generated_at || def?.generated_at || null;
    const seen = new Set();
    const merged = [];
    for (const p of [...(def?.projects || []), ...(cat?.projects || [])]) {
      const id = clean(p?.project_id, 40);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      merged.push(withLatestStep(p, latest?.steps));
    }
    projects = merged.sort((a, b) =>
      String(b?.current_milestone_date || b?.noticed_date || "").localeCompare(
        String(a?.current_milestone_date || a?.noticed_date || ""),
      ),
    );
  } catch {
    return {
      state,
      result: { availability: "unavailable", results: [], total_matches: 0, pagination: { limit: LAND_PAGE_LIMIT, returned: 0 }, freshness: { as_of: null } },
      statusCounts: { all: 0 },
    };
  }

  const baseFiltered = projects.filter((p) => {
    if (state.borough && clean(p.borough, 40) !== state.borough) return false;
    if (state.procedure && clean(p.ulurp_non, 40) !== state.procedure) return false;
    if (state.q) {
      const needle = state.q.toLowerCase();
      const hay = [p.project_id, p.project_name, p.primary_applicant, p.borough, p.community_district, p.actions, p.current_milestone, p.ulurp_numbers].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  const statusCounts = { all: baseFiltered.length };
  for (const bucket of STATUS_BUCKETS) {
    statusCounts[bucket.id] = baseFiltered.filter((p) => matchesStatusFilter(p, bucket.id)).length;
  }

  const matched = baseFiltered.filter((p) => matchesStatusFilter(p, state.status));
  const totalPages = Math.max(1, Math.ceil(matched.length / LAND_PAGE_LIMIT));
  const safePage = Math.min(state.page, totalPages);
  const start = (safePage - 1) * LAND_PAGE_LIMIT;
  const slice = matched.slice(start, start + LAND_PAGE_LIMIT);

  return {
    state: { ...state, page: safePage },
    statusCounts,
    result: {
      capability_reference: LAND_PAGE_CAPABILITY,
      availability: slice.length ? "complete" : "empty",
      results: slice,
      total_matches: matched.length,
      catalog_total: projects.length,
      pagination: {
        limit: LAND_PAGE_LIMIT,
        page: safePage,
        total_pages: totalPages,
        returned: slice.length,
        next_cursor: safePage < totalPages ? String(safePage + 1) : null,
      },
      freshness: { as_of: generatedAt },
    },
  };
}

function renderStatusBar(state, statusCounts) {
  const link = (label, status, count, current) =>
    `<a class="cap-hub-tab" href="${esc(landHref(state, { set: { status }, drop: ["page"] }))}"${current ? ' aria-current="page"' : ""}>${esc(label)} <span class="cap-tab-count">${esc(Number(count).toLocaleString("en-US"))}</span></a>`;
  const items = [link("All applications", "", statusCounts.all ?? 0, !state.status)];
  for (const bucket of STATUS_BUCKETS) {
    const count = statusCounts[bucket.id] || 0;
    if (!count && state.status !== bucket.id) continue;
    items.push(link(bucket.label, bucket.id, count, state.status === bucket.id));
  }
  return `<nav class="cap-hub-tabs cap-stage-bar" aria-label="Application status">${items.join("")}</nav>`;
}

function renderFilterForm(state) {
  const boroOpts = [`<option value="">All boroughs</option>`, ...BOROUGHS.map((b) => `<option${b === state.borough ? " selected" : ""}>${esc(b)}</option>`)].join("");
  const procOpts = [`<option value="">All procedures</option>`, ...PROCEDURES.map((p) => `<option${p === state.procedure ? " selected" : ""}>${esc(p)}</option>`)].join("");
  return `<form class="cap-filter-bar cap-contracts-form" method="get" action="${LAND_PAGE_ROUTE}" role="search" aria-label="Filter land-use applications">${state.status ? `<input type="hidden" name="status" value="${esc(state.status)}">` : ""}${state.ui ? `<input type="hidden" name="ui" value="${esc(state.ui)}">` : ""}<div class="cap-filter-grid"><div class="cap-field cap-field-wide"><label for="land-q">Keyword or place</label><input id="land-q" type="search" name="q" value="${esc(state.q)}" placeholder="Gowanus, rezoning, 79 Rivington"></div><div class="cap-field"><label for="land-borough">Borough</label><select id="land-borough" name="borough">${boroOpts}</select></div><div class="cap-field"><label for="land-proc">Procedure</label><select id="land-proc" name="procedure">${procOpts}</select></div><div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div></div></form>`;
}

function renderChips(state) {
  const chips = [
    state.q ? { label: `Keyword: ${state.q}`, href: landHref(state, { drop: ["q", "page"] }) } : null,
    state.borough ? { label: `Borough: ${state.borough}`, href: landHref(state, { drop: ["borough", "page"] }) } : null,
    state.procedure ? { label: `Procedure: ${state.procedure}`, href: landHref(state, { drop: ["procedure", "page"] }) } : null,
  ].filter(Boolean);
  if (!chips.length) return "";
  const items = chips.map((chip) => `<li><a class="cap-chip" href="${esc(chip.href)}" aria-label="${esc(`Remove filter: ${chip.label}`)}">${esc(chip.label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`).join("");
  const clear = chips.length > 1 ? `<li><a class="cap-chip cap-chip-clear" href="${esc(landHref(state, { drop: ["q", "borough", "procedure", "page"] }))}">Clear all filters</a></li>` : "";
  return `<ul class="cap-chip-row" aria-label="Active filters">${items}${clear}</ul>`;
}

/** One land-use application as the shared record card: milestone, status and place are its facts. */
export function landRecordCard(project) {
  const id = clean(project.project_id, 40);
  const name = clean(project.project_name, 200) || id;
  const href = landProjectHref(id);
  return recordCardData({
    id,
    kind: "land_use",
    kindLabel: "Land use",
    deadline: recordCardDeadline(project.current_milestone_date, { label: "Updated", mode: "none" }),
    title: name,
    href,
    facts: landListFacts(project),
    primary: { label: "Open the application", href },
  });
}

function renderRow(project) {
  const card = landRecordCard(project);
  return renderRecordCardHTML(card, { esc, heading: "h2", headingClassName: "cap-row-title", className: "cap-row", idAttribute: false, attributes: ` data-id="${esc(card.id)}"` });
}

function renderCount(state, result) {
  if (!result?.total_matches) return "";
  const total = result.total_matches.toLocaleString("en-US");
  const noun = result.total_matches === 1 ? "land-use application" : "land-use applications";
  const shown = result.pagination?.returned || 0;
  const start = (state.page - 1) * LAND_PAGE_LIMIT + 1;
  const text = result.total_matches > LAND_PAGE_LIMIT && shown
    ? `Showing ${start}–${start + shown - 1} of ${total} ${noun}`
    : `${total} ${noun}`;
  return `<p class="cap-result-count" role="status">${esc(text)} · <a href="/browse/zoning/?view=map">Open interactive map →</a></p>`;
}

function renderPagination(state, result) {
  const links = [];
  if (state.page > 1) links.push(`<a href="${esc(landHref(state, { set: { page: state.page - 1 } }))}" rel="prev">Previous ${LAND_PAGE_LIMIT}</a>`);
  if (result?.pagination?.next_cursor) links.push(`<a href="${esc(landHref(state, { set: { page: state.page + 1 } }))}" rel="next">Next ${LAND_PAGE_LIMIT}</a>`);
  return links.length ? `<nav class="cap-pagination" aria-label="More land-use applications">${links.join("")}</nav>` : "";
}

function renderEmpty(state, result) {
  if (result?.availability === "unavailable") {
    return `<section class="cap-empty" aria-labelledby="land-empty-title" data-empty-reason="unavailable"><h2 id="land-empty-title">Land-use applications could not be read</h2><p>The list is not available right now. <a href="${esc(landHref(state))}">Reload this page</a>.</p></section>`;
  }
  const removals = [
    state.q ? `<li><a href="${esc(landHref(state, { drop: ["q", "page"] }))}">Remove keyword ${esc(state.q)}</a></li>` : "",
    state.borough ? `<li><a href="${esc(landHref(state, { drop: ["borough", "page"] }))}">Show all boroughs</a></li>` : "",
    state.procedure ? `<li><a href="${esc(landHref(state, { drop: ["procedure", "page"] }))}">Show all procedures</a></li>` : "",
    state.status ? `<li><a href="${esc(landHref(state, { drop: ["status", "page"] }))}">Show all statuses</a></li>` : "",
  ].join("");
  return `<section class="cap-empty" aria-labelledby="land-empty-title" data-empty-reason="no-match"><h2 id="land-empty-title">No land-use applications match this selection</h2><p>Try a broader place or clear a filter.</p>${removals ? `<ul class="cap-empty-links">${removals}</ul>` : ""}</section>`;
}

export function renderLandCapabilityPage(result, { state, statusCounts = { all: 0 }, externalReturn = null, externalBridge = null, assetPrefix = "/" } = {}) {
  const rows = Array.isArray(result?.results) ? result.results : [];
  const href = landHref(state);
  const xmlHref = `${href}${href.includes("?") ? "&" : "?"}format=xml`;
  const asOf = landDay(result?.freshness?.as_of);
  const provenance = `<p class="cap-provenance">NYC Zoning Application Portal (ZAP)${asOf ? `, updated ${esc(asOf)}` : ""}.</p>`;
  const body = `<link rel="stylesheet" href="${esc(`${assetPrefix}contracts-capability.css`)}"><header class="cap-header"><div><h1>Land-use applications</h1><p class="cap-subtitle">NYC zoning, ULURP, ELURP and land-use filings — newest activity first.</p></div></header><div data-land-region data-browse-facet="zoning">${result?.availability === "unavailable" ? "" : `${renderStatusBar(state, statusCounts)}${renderFilterForm(state)}${renderChips(state)}${renderCount(state, result)}`}${rows.length ? `<ul class="cap-list" data-land-list>${rows.map(renderRow).join("")}</ul>` : renderEmpty(state, result)}${renderPagination(state, result)}${provenance}</div>`;
  return renderCapabilityPageShell({
    route: LAND_PAGE_ROUTE,
    title: "Land-use applications",
    description: "New York City zoning, ULURP, and land-use applications, newest activity first.",
    capabilityRef: LAND_PAGE_CAPABILITY,
    activeNav: "browse",
    activeTab: "land",
    tabCounts: result?.catalog_total ? { land: result.catalog_total } : null,
    canonicalHref: `https://cityscroll.org${LAND_PAGE_ROUTE}`,
    currentHref: href,
    xmlHref,
    externalReturn,
    externalBridge,
    bodyHtml: body,
    assetPrefix,
  });
}

export function renderLandCapabilityXml(result, { state } = {}) {
  return serializeCapabilityXml(LAND_PAGE_CAPABILITY, result, {
    route: state ? landHref(state) : LAND_PAGE_ROUTE,
    generatedAt: result?.freshness?.as_of || null,
  });
}
