import {
  PROPERTY_BROWSE_CAPABILITY_REFERENCE,
  PROPERTY_BROWSE_ROUTE,
  PROPERTY_BROWSE_SCHEMA,
  PROPERTY_LAYERS,
  PROPERTY_PAGE_SIZE,
  PROPERTY_QUERY_LIMIT,
} from "../capabilities/property.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { activeZapBblsByProject, PARCEL_SPINE_DATA_ROOT, PARCEL_SPINE_MANIFEST_SCHEMA } from "./parcel_open_data_spines.mjs";
import { bblReaderLabel } from "./bbl_reader.mjs";
import { BBL_BOROUGH_BY_DIGIT, EXACT_BBL_METHOD } from "./parcel_scope.mjs";

const BOROUGHS = ["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island"];
const BBL = /^[1-5]\d{9}$/;
const NOTICE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TITLE = "Property & parcels";
const DESCRIPTION = "Find NYC tax lots and City Record disposition notices by borough, address, BBL, or connected process.";
const clean = (value, max) => String(value ?? "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const compare = (a, b) => (a < b ? -1 : Number(a > b));
const isIndex = (value) => value && typeof value === "object" && !Array.isArray(value);
const list = (value) => Array.isArray(value) ? value : [];

export function parsePropertyQuery(params) {
  const borough = clean(params.get("borough") || params.get("boro"), 20).toLowerCase();
  const process = clean(params.get("process"), 20).toLowerCase();
  const page = Number(params.get("page"));
  return {
    q: clean(params.get("q"), PROPERTY_QUERY_LIMIT),
    borough: BOROUGHS.find((name) => name.toLowerCase() === borough) || "",
    process: Object.hasOwn(PROPERTY_LAYERS, process) ? process : "",
    page: Number.isSafeInteger(page) && page >= 1 ? page : 1,
  };
}

function propertyHref(state, overrides = {}) {
  const next = { ...state, ...overrides };
  const params = new URLSearchParams();
  for (const key of ["q", "borough", "process"]) {
    if (next[key]) params.set(key, next[key]);
  }
  if (next.page > 1) params.set("page", next.page);
  const search = params.toString();
  return search ? `${PROPERTY_BROWSE_ROUTE}?${search}` : PROPERTY_BROWSE_ROUTE;
}

function noticeView(row, id) {
  return {
    id,
    label: clean(row?.short_title || row?.label, 180) || `Notice ${id}`,
    href: `/notices/${id}`,
  };
}

function exactBblQuery(q) {
  const digits = q.replace(/[ -]/g, "");
  return BBL.test(digits) ? digits : null;
}

/**
 * Project only published relations. Dispositions, active ZAP, and exact BBLs
 * named by the parcel-spine manifest admit lots; other layers attach by exact
 * BBL. A notice outside the graph stays a notice.
 */
function buildPropertyBrowseResult({ propertyRows, graphIndex, activeZap, spineBbls, cofoBbls, lienBbls }, state) {
  const missingLayers = [
    ...(!propertyRows || !graphIndex ? ["disposition"] : []),
    ...(!activeZap ? ["zap"] : []),
    ...(!graphIndex ? ["ll48"] : []),
    ...(!cofoBbls ? ["cofo"] : []),
    ...(!lienBbls ? ["tax-lien"] : []),
  ];
  const observationsById = new Map((propertyRows || [])
    .filter((row) => NOTICE_ID.test(row?.request_id || ""))
    .map((row) => [row.request_id, row]));
  const parcels = new Map();
  const linkedNoticeIds = new Set();
  const queryBbl = exactBblQuery(state.q);
  const words = state.q.toLowerCase().split(" ").filter(Boolean);
  const matchesWords = (text) => words.every((word) => text.toLowerCase().includes(word));
  const admit = (bbl) => {
    if (!parcels.has(bbl)) parcels.set(bbl, { addresses: new Set(), notices: new Map(), layers: new Set() });
    return parcels.get(bbl);
  };
  for (const [bbl, bucket] of Object.entries(graphIndex || {})) {
    if (!BBL.test(bbl) || (queryBbl && bbl !== queryBbl) || bucket?.bbl !== bbl || bucket.parcel_ref !== `bbl:${bbl}`) continue;
    const notices = list(bucket.property_notices).filter((row) => NOTICE_ID.test(row?.request_id || ""));
    if (!notices.length) continue;
    const parcel = admit(bbl);
    parcel.layers.add("disposition");
    if (list(bucket.land_projects).some((project) => project?.project_id)) parcel.layers.add("zap");
    for (const item of list(bucket.ll48?.items)) {
      if (item?.bbl !== bbl) continue;
      parcel.layers.add("ll48");
      const address = clean(item.address, 120);
      if (address) parcel.addresses.add(address);
    }
    for (const notice of notices) {
      const id = notice.request_id;
      linkedNoticeIds.add(id);
      const observed = observationsById.get(id);
      parcel.notices.set(id, {
        ...noticeView(observed || notice, id),
        date: clean(observed?.start_date || notice.when, 30),
      });
      for (const item of list(observed?.property_location?.addresses)) {
        const address = clean(item?.label, 120);
        if (item?.bbl === bbl && address) parcel.addresses.add(address);
      }
    }
  }
  for (const bbl of activeZap || []) {
    if (!queryBbl || bbl === queryBbl) admit(bbl).layers.add("zap");
  }
  for (const bbl of spineBbls || []) {
    if (!BBL.test(bbl) || (queryBbl && bbl !== queryBbl)) continue;
    admit(bbl);
  }

  const rows = [];
  for (const [bbl, parcel] of parcels) {
    const borough = BBL_BOROUGH_BY_DIGIT[bbl[0]];
    if (state.borough && state.borough !== borough) continue;
    if (cofoBbls?.has(bbl)) parcel.layers.add("cofo");
    if (lienBbls?.has(bbl)) parcel.layers.add("tax-lien");
    if (state.process && !parcel.layers.has(state.process)) continue;
    const addresses = [...parcel.addresses].sort(compare);
    const notices = [...parcel.notices.values()].sort((a, b) => compare(b.date, a.date) || compare(a.id, b.id));
    const matchedAddress = addresses.find((address) => matchesWords(address));
    const matchedNotice = notices.find((notice) => matchesWords(notice.label));
    if (!queryBbl && !matchedAddress && !matchedNotice && !matchesWords(bbl)) continue;
    const notice = matchedNotice || notices[0];
    rows.push({
      kind: "parcel",
      id: bbl,
      label: matchedAddress || addresses[0] || `BBL ${bbl}`,
      href: `/parcels/${bbl}/`,
      borough,
      processes: Object.keys(PROPERTY_LAYERS).filter((process) => parcel.layers.has(process)),
      process_count: parcel.layers.size,
      ...(notice ? { notice: { id: notice.id, label: notice.label, href: notice.href } } : {}),
    });
  }
  rows.sort((a, b) => b.process_count - a.process_count || compare(a.id, b.id));

  if (!queryBbl && (!state.process || state.process === "disposition")) {
    const unlinked = [];
    for (const [id, row] of observationsById) {
      if (linkedNoticeIds.has(id)) continue;
      const boroughs = BOROUGHS.filter((name) => list(row.property_location?.boroughs).includes(name));
      if (state.borough && !boroughs.includes(state.borough)) continue;
      const notice = noticeView(row, id);
      if (!matchesWords(`${notice.label} ${list(row.property_location?.addresses).map((item) => clean(item?.label, 120)).join(" ")}`)) continue;
      unlinked.push({ kind: "notice", ...notice, boroughs, date: clean(row.start_date, 30) });
    }
    unlinked.sort((a, b) => compare(b.date, a.date) || compare(a.id, b.id));
    for (const { date, ...notice } of unlinked) rows.push(notice);
  }

  const page = Math.min(state.page, Math.max(1, Math.ceil(rows.length / PROPERTY_PAGE_SIZE)));
  const offset = (page - 1) * PROPERTY_PAGE_SIZE;
  const available = Boolean(propertyRows || graphIndex || activeZap || spineBbls?.length);
  return {
    schema: PROPERTY_BROWSE_SCHEMA,
    availability: !available ? "unavailable" : missingLayers.length ? "partial" : rows.length ? "complete" : "empty",
    missing_layers: missingLayers,
    total_matches: available ? rows.length : null,
    results: rows.slice(offset, offset + PROPERTY_PAGE_SIZE),
    pagination: { page, previous_page: page > 1 ? page - 1 : null, next_page: offset + PROPERTY_PAGE_SIZE < rows.length ? page + 1 : null },
  };
}

export async function loadPropertyPage(state, { readAsset }) {
  async function read(name, project) {
    try {
      const response = await readAsset(`/data/${name}.json`);
      return response?.ok ? project(await response.json()) : null;
    } catch {
      return null;
    }
  }
  async function readActiveZap() {
    const [catalog, zap] = await Promise.all([
      read("land_project_catalog", (data) => data),
      read("zap_bbl_warehouse_lookup", (data) => data),
    ]);
    if (!Array.isArray(catalog?.projects) || !Array.isArray(zap?.rows)) return null;
    return new Set([...activeZapBblsByProject(catalog, zap).values()].flatMap(({ bbls }) => bbls));
  }
  async function readSpineBbls() {
    try {
      const response = await readAsset(`${PARCEL_SPINE_DATA_ROOT}/manifest.json`);
      if (!response?.ok) return null;
      const type = String(response.headers?.get?.("content-type") || "");
      if (/text\/html/i.test(type)) return null;
      const data = await response.json();
      if (data?.schema !== PARCEL_SPINE_MANIFEST_SCHEMA || !Array.isArray(data.bbls)) return null;
      const bbls = [];
      for (const value of data.bbls) {
        if (typeof value === "string" && BBL.test(value) && !bbls.includes(value)) bbls.push(value);
      }
      return bbls;
    } catch {
      return null;
    }
  }
  const [propertyRows, graphIndex, activeZap, spineBbls] = await Promise.all([
    read("property_domain_observations", (data) => Array.isArray(data?.property_rows) ? data.property_rows : null),
    read("property_cross_domain_lookup", (data) =>
      list(data?.provenance?.methods).includes(EXACT_BBL_METHOD) && isIndex(data.by_bbl) ? data.by_bbl : null),
    readActiveZap(),
    readSpineBbls(),
  ]);
  const queryBbl = exactBblQuery(state.q);
  const candidates = queryBbl ? [queryBbl] : [...new Set([...Object.keys(graphIndex || {}), ...(activeZap || []), ...(spineBbls || [])])];
  // These citywide files are larger than the directory. Retain only membership
  // for candidate lots and release one decoded file before reading the next.
  const cofoBbls = await read("dob_cofo_lookup", (data) =>
    data?.method === EXACT_BBL_METHOD && isIndex(data.by_bbl)
      ? new Set(candidates.filter((bbl) => list(data.by_bbl[bbl]).some((row) => row?.bbl === bbl && row.job_number)))
      : null);
  const lienBbls = await read("tax_lien_sale_bbl", (data) =>
    isIndex(data?.rows) && Array.isArray(data.field_order)
      ? new Set(candidates.filter((bbl) => Array.isArray(data.rows[bbl])))
      : null);
  const result = buildPropertyBrowseResult({ propertyRows, graphIndex, activeZap, spineBbls, cofoBbls, lienBbls }, state);
  return { result, state: { ...state, page: result.pagination.page } };
}

function select(id, label, current, options) {
  const choices = options.map(([value, text]) => `<option value="${esc(value)}"${current === value ? " selected" : ""}>${esc(text)}</option>`).join("");
  return `<div class="cap-field"><label for="property-${id}">${label}</label><select id="property-${id}" name="${id}">${choices}</select></div>`;
}

function renderForm(state) {
  return `<form class="cap-filter-bar cap-contracts-form" role="search" aria-label="Filter property records" action="${PROPERTY_BROWSE_ROUTE}" method="get"><div class="cap-filter-grid">
    <div class="cap-field cap-field-wide"><label for="property-q">Address, BBL, or keyword</label><input id="property-q" type="search" name="q" maxlength="${PROPERTY_QUERY_LIMIT}" value="${esc(state.q)}"></div>
    ${select("borough", "Borough", state.borough, [["", "All boroughs"], ...BOROUGHS.map((borough) => [borough, borough])])}
    ${select("process", "Process", state.process, [["", "All processes"], ...Object.entries(PROPERTY_LAYERS)])}
    <div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div>
  </div></form>`;
}

function renderChips(state) {
  const labels = { q: state.q, borough: state.borough, process: PROPERTY_LAYERS[state.process] };
  const chips = Object.entries(labels).filter(([, label]) => label).map(([key, label]) =>
    `<li><a class="cap-chip" href="${esc(propertyHref(state, { [key]: "", page: 1 }))}" aria-label="Remove filter: ${esc(label)}">${esc(label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`);
  if (!chips.length) return "";
  if (chips.length > 1) chips.push(`<li><a class="cap-chip cap-chip-clear" href="${PROPERTY_BROWSE_ROUTE}">Clear all filters</a></li>`);
  return `<ul class="cap-chip-row" aria-label="Active filters">${chips.join("")}</ul>`;
}

function parcelEvidence(row) {
  const layers = row.processes.map((process) => PROPERTY_LAYERS[process]).join(" · ");
  return `<p class="cap-row-meta">${esc(row.borough)} · BBL ${row.id}</p><p class="cap-row-meta" data-process-count="${row.process_count}">${row.process_count} connected ${row.process_count === 1 ? "process" : "processes"} · ${esc(layers)}</p>${row.notice ? `<p class="cap-row-meta">City Record notice <a href="${row.notice.href}">${esc(row.notice.label)}</a></p>` : ""}`;
}

function renderRow(row) {
  const meta = row.kind === "parcel" ? parcelEvidence(row)
    : `<p class="cap-row-meta">${esc([...row.boroughs, "Disposition notice"].join(" · "))}</p>`;
  return `<li class="cap-row" data-id="${row.id}" data-kind="${row.kind}"><div class="cap-row-main"><h2 class="cap-row-title"><a href="${row.href}">${esc(row.label)}</a></h2>${meta}</div></li>`;
}

export function renderPropertyCapabilityPage(result, { state, ...shell }) {
  const href = propertyHref(state);
  const { previous_page: previous, next_page: next } = result.pagination;
  const pages = [
    previous ? `<a rel="prev" href="${esc(propertyHref(state, { page: previous }))}">Previous page</a>` : "",
    next ? `<a rel="next" href="${esc(propertyHref(state, { page: next }))}">Next page</a>` : "",
  ].join("");
  const count = result.total_matches;
  const status = result.availability === "unavailable" ? "The property directory is temporarily unavailable."
    : result.availability === "partial" ? `Some records are unavailable (${result.missing_layers.map((key) => PROPERTY_LAYERS[key]).join(", ")}). Counts reflect the records we could read.` : "";
  return renderCapabilityPageShell({
    ...shell,
    route: PROPERTY_BROWSE_ROUTE,
    title: TITLE,
    description: DESCRIPTION,
    capabilityRef: PROPERTY_BROWSE_CAPABILITY_REFERENCE,
    currentHref: href,
    xmlHref: `${href}${href.includes("?") ? "&" : "?"}format=xml`,
    showMcpLink: false,
    bodyHtml: `<link rel="stylesheet" href="/contracts-capability.css"><header class="cap-header"><div><h1>${esc(TITLE)}</h1><p class="cap-subtitle">${DESCRIPTION}</p></div></header>
      ${renderForm(state)}${renderChips(state)}${status ? `<p class="cap-provenance">${esc(status)}</p>` : ""}
      ${count === null ? "" : `<p class="cap-result-count" role="status">${count.toLocaleString("en-US")} ${count === 1 ? "result" : "results"}</p>`}
      ${result.results.length ? `<ul class="cap-list">${result.results.map(renderRow).join("")}</ul>` : count === 0 ? '<p class="cap-empty">No property records match these filters.</p>' : ""}
      ${pages ? `<nav class="cap-pagination" aria-label="Property result pages">${pages}</nav>` : ""}
      <p class="cap-provenance">BBL means borough, block, and lot. Connections come from published records that share a BBL. <a href="/browse/property/?ui=legacy">Open the disposition explorer</a>.</p>`,
  });
}

export function renderPropertyCapabilityXml(result, { state }) {
  return serializeCapabilityXml(PROPERTY_BROWSE_CAPABILITY_REFERENCE, result, { route: propertyHref(state) });
}

/** A directory-listed lot can still open while its fuller biography is absent. */
export function renderPropertyParcelSummary(row) {
  const place = bblReaderLabel(row.id);
  const heldAddress = row.label && !/^BBL\b/i.test(row.label);
  const title = heldAddress ? row.label : (place || row.label);
  const beneath = heldAddress && place ? `<p class="cap-subtitle">${esc(place)}</p>` : "";
  return renderCapabilityPageShell({
    route: row.href,
    title,
    fallbackBackHref: PROPERTY_BROWSE_ROUTE,
    fallbackBackLabel: "Browse property",
    bodyHtml: `<header class="cap-header"><h1>${esc(title)}</h1>${beneath}</header>${parcelEvidence(row)}<p>The full parcel biography is unavailable. These connections come from published records that share this BBL.</p>`,
  });
}
