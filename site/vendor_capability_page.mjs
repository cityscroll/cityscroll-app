// Vendor pages composed on the shared capability shell.
//
// /vendors/ is the directory: it is a pure projection of `organizations.browse@1`
// (the vendor rows that carry linked awards and agencies), with the largest
// registered values from `contracts.analysis@1` beside it. /vendors/<name>/ is
// the per-vendor page: a projection of one `contracts.browse@1` read, built by
// site/vendor_document.mjs (the entity dossier and relationship capabilities
// answer `not_yet_public` for a vendor name, so they are not a source).
//
// Both pages render the same objects the capabilities return and serialize the
// same objects as semantic XML, so the HTML and `?format=xml` cannot drift. The
// pages run no script and make no browser request to a data host.

import { PEOPLE_ORGANIZATIONS_READ_MODEL_SCHEMAS } from "../capabilities/people_organizations.mjs";
import { browseLoadedOrganizations } from "./people_capability_page.mjs";
import { serializeCapabilityXml, wantsSemanticXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { renderConnectedRecordsSection } from "./connected_records_section.mjs";
import { renderHowThisComparesSection } from "./how_this_compares.mjs";
import {
  VENDOR_DOCUMENT_SCHEMA,
  renderVendorContracts,
  renderVendorCiteOrReproduce,
  renderVendorCorporateEntity,
  renderVendorEvidence,
  renderVendorHero,
  renderVendorKpis,
  renderVendorProvenance,
  renderVendorStateBody,
  vendorDate,
  vendorMoney,
  vendorSubtitle,
} from "./vendor_document.mjs";
import { renderVendorPayments, vendorPaidText } from "./vendor_payments_section.mjs";
import { renderVendorContractRecord } from "./vendor_contract_record_section.mjs";
import { vendorStem } from "./vendor_stem.mjs";
import { recordCardHTML } from "./record_card.mjs";
import { readDataPlaneJson } from "../worker/src/lib/data_plane_json.mjs";

export const VENDOR_DIRECTORY_SCHEMA = "cityscroll.vendor_directory.v1";
export const VENDOR_DIRECTORY_PAGE_SIZE = 25;
export const VENDOR_DIRECTORY_REGISTERED_SIZE = 10;
const ORGANIZATIONS_READ_MODEL = "https://api.cityscroll.org/people-organizations";
// Same published artifact the people directory reads. The HTTP browse adapter
// reports unavailable when it cannot load this file; the directory then reads
// the artifact itself so vendor rows still render.
const ORGANIZATIONS_MODEL_PATH = "/data/people_organizations_read_model.json";
const ORGANIZATIONS_MODEL_URL = `https://cityscroll.org${ORGANIZATIONS_MODEL_PATH}`;
const ORGANIZATIONS_PAGE = 100;
const ORGANIZATIONS_MAX_PAGES = 5;
const QUERY_MAX = 80;
const STEM_PREFIX = "vendor:stem:";

const clean = (value, max = 300) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

import { externalReturnSpec } from "./external_bridge.mjs";
import { humanDateText } from "./human_date.mjs";

const count = (value) => Number(value).toLocaleString("en-US");

function plural(value, one, many = `${one}s`) {
  return `${count(value)} ${value === 1 ? one : many}`;
}

function vendorHref(stem) {
  return `/vendors/${encodeURIComponent(stem)}/`;
}

function stemOfRef(ref) {
  const value = clean(ref, 400);
  if (!value.startsWith(STEM_PREFIX)) return "";
  try {
    return vendorStem(decodeURIComponent(value.slice(STEM_PREFIX.length)));
  } catch {
    return "";
  }
}

// ── Reads ────────────────────────────────────────────────────────────────

async function readJson(url, capabilityReference) {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.capability_reference === capabilityReference ? body : null;
  } catch {
    return null;
  }
}

function organizationsUrl(env, params) {
  const url = new URL(String(env?.PEOPLE_ORGANIZATIONS_READ_MODEL || ORGANIZATIONS_READ_MODEL).replace(/\/$/, ""));
  for (const [key, value] of Object.entries(params)) if (value !== "" && value != null) url.searchParams.set(key, String(value));
  return url;
}

function browseUsable(result) {
  return Boolean(result && result.availability !== "unavailable" && Array.isArray(result.results));
}

async function readVendorRows(env, query) {
  const rows = [];
  let cursor = "";
  let first = null;
  for (let page = 0; page < ORGANIZATIONS_MAX_PAGES; page += 1) {
    const result = await readJson(
      organizationsUrl(env, { kind: "vendor", q: query, limit: ORGANIZATIONS_PAGE, cursor }),
      "organizations.browse@1",
    );
    if (!browseUsable(result)) return page === 0 ? null : { ...first, results: rows };
    first ||= result;
    rows.push(...result.results);
    cursor = clean(result.pagination?.next_cursor, 400);
    // Unfiltered, this page lists the vendors with matched award notices. They
    // come first; every other paid or contracted company is found by name.
    if (!result.pagination?.truncated || !cursor || (!query && !result.results.at(-1)?.award_count)) break;
  }
  return { ...first, results: query ? rows : rows.filter((row) => row.award_count > 0) };
}

async function parseOrganizationsModel(response) {
  if (!response?.ok) return null;
  const type = response.headers?.get?.("content-type") || "";
  if (/\btext\/html\b/i.test(type)) return null;
  try {
    const model = await response.json();
    if (!model || !Array.isArray(model.rows)) return null;
    if (!PEOPLE_ORGANIZATIONS_READ_MODEL_SCHEMAS.includes(model.schema)) return null;
    return model;
  } catch {
    return null;
  }
}

async function loadOrganizationsModel(env, requestUrl) {
  try {
    const { payload } = await readDataPlaneJson(env, ORGANIZATIONS_MODEL_URL);
    if (payload && Array.isArray(payload.rows) && PEOPLE_ORGANIZATIONS_READ_MODEL_SCHEMAS.includes(payload.schema)) {
      return payload;
    }
  } catch {
    // A missing data-store binding still allows an injected asset in tests.
  }
  const origin = requestUrl ? new URL(requestUrl).origin : "https://cityscroll.org";
  if (typeof env?.ASSETS?.fetch === "function") {
    try {
      const response = await env.ASSETS.fetch(new Request(`${origin}${ORGANIZATIONS_MODEL_PATH}`, {
        headers: { Accept: "application/json" },
      }));
      return await parseOrganizationsModel(response);
    } catch {
      return null;
    }
  }
  return null;
}

async function browsePublishedModel(model, { kind, query = "" }) {
  const rows = [];
  let cursor = "";
  let first = null;
  for (let page = 0; page < ORGANIZATIONS_MAX_PAGES; page += 1) {
    let result;
    try {
      result = await browseLoadedOrganizations(model, {
        kind,
        query,
        limit: ORGANIZATIONS_PAGE,
        ...(cursor ? { cursor } : {}),
      });
    } catch {
      return page === 0 ? null : { ...first, results: rows };
    }
    if (!browseUsable(result)) return page === 0 ? null : { ...first, results: rows };
    first ||= result;
    rows.push(...result.results);
    cursor = clean(result.pagination?.next_cursor, 400);
    if (!result.pagination?.truncated || !cursor) break;
  }
  return { ...first, results: rows };
}

function analysisUrl(env) {
  const base = String(env?.CONTRACTS_READ_MODEL || "https://api.cityscroll.org/contracts").replace(/\/$/, "");
  const url = new URL(`${base}/analysis`);
  url.searchParams.set("group_by", "vendor");
  url.searchParams.set("measure", "current");
  url.searchParams.set("limit", String(VENDOR_DIRECTORY_REGISTERED_SIZE));
  url.searchParams.set("sample_limit", "1");
  return url;
}

/**
 * One directory read: the vendor rows (narrowed by the query when given), the
 * agency rows that name the agency filter, and, for the unfiltered directory,
 * the largest registered values.
 */
export async function readVendorDirectory(env, { query = "", agency = "", requestUrl = "" } = {}) {
  const wantsRegistered = !query && !agency;
  let [vendors, agencies] = [null, null];
  const registeredPromise = wantsRegistered ? readJson(analysisUrl(env), "contracts.analysis@1") : Promise.resolve(null);
  [vendors, agencies] = await Promise.all([
    readVendorRows(env, query),
    readJson(organizationsUrl(env, { kind: "agency", limit: ORGANIZATIONS_PAGE }), "organizations.browse@1"),
  ]);
  if (!browseUsable(vendors)) {
    const model = await loadOrganizationsModel(env, requestUrl);
    if (model) {
      const modelVendors = await browsePublishedModel(model, { kind: "vendor", query });
      if (browseUsable(modelVendors)) {
        vendors = modelVendors;
        if (!browseUsable(agencies)) agencies = await browsePublishedModel(model, { kind: "agency" });
      }
    }
  }
  return { vendors, agencies, registered: await registeredPromise };
}

// ── View ─────────────────────────────────────────────────────────────────

function vendorRow(row) {
  const stem = stemOfRef(row?.entity_ref || row?.id);
  const label = clean(row?.label, 200);
  if (!stem || !label) return null;
  return {
    id: clean(row.entity_ref || row.id, 400),
    title: label,
    stem,
    href: vendorHref(stem),
    award_count: Number.isInteger(row.award_count) ? row.award_count : 0,
    agency_count: Number.isInteger(row.agency_count) ? row.agency_count : 0,
    agency_ids: Array.isArray(row.agency_ids) ? row.agency_ids.map((id) => clean(id, 200)).filter(Boolean) : [],
    ...(row.payments?.measure === "money_paid" ? { paid: { amount_usd: row.payments.amount_usd, fiscal_year: row.payments.fiscal_year, complete: row.payments.complete } } : {}),
    ...(Number.isInteger(row.contract_record_count) ? { contract_record_count: row.contract_record_count } : {}),
  };
}

function registeredRows(result) {
  if (!result || result.availability !== "complete" || !Array.isArray(result.groups)) return [];
  const seen = new Set();
  const rows = [];
  for (const group of result.groups) {
    const stem = vendorStem(clean(group?.label, 200));
    if (stem.length < 3 || seen.has(stem) || typeof group.value !== "number" || !Number.isFinite(group.value)) continue;
    seen.add(stem);
    rows.push({
      title: clean(group.label, 200),
      stem,
      href: vendorHref(stem),
      value: Math.round(group.value * 100) / 100,
      contract_count: Number.isInteger(group.contract_count) ? group.contract_count : 0,
    });
  }
  return rows;
}

/**
 * @param {{query?: string, agency?: string, page?: number}} request the reader's filters
 * @param {{vendors: object|null, agencies: object|null, registered: object|null}} reads
 */
export function buildVendorDirectoryView({ query = "", agency = "", page = 1 } = {}, reads = {}) {
  const base = {
    schema: VENDOR_DIRECTORY_SCHEMA,
    name: "Vendors",
    canonical_href: "/vendors/",
    query: clean(query, QUERY_MAX),
  };
  const browse = reads.vendors;
  if (!browse || browse.availability === "unavailable" || !Array.isArray(browse.results)) {
    return { ...base, state: "unavailable", agency: "", agencies: [], items: [], total_count: 0, registered: [], page: 1, page_count: 1 };
  }
  const agencyLabels = new Map();
  for (const row of Array.isArray(reads.agencies?.results) ? reads.agencies.results : []) {
    const id = clean(row?.id, 200);
    const label = clean(row?.label, 200);
    if (id && label) agencyLabels.set(id, label);
  }
  const seen = new Set();
  const all = [];
  for (const row of browse.results) {
    const vendor = vendorRow(row);
    if (!vendor || seen.has(vendor.stem)) continue;
    seen.add(vendor.stem);
    all.push(vendor);
  }
  const agencyIds = new Set(all.flatMap((vendor) => vendor.agency_ids));
  const agencies = [...agencyIds]
    .filter((id) => agencyLabels.has(id))
    .map((id) => ({ id, label: agencyLabels.get(id) }))
    .sort((left, right) => left.label.localeCompare(right.label));
  const selected = agencies.some((entry) => entry.id === agency) ? agency : "";
  const matched = (selected ? all.filter((vendor) => vendor.agency_ids.includes(selected)) : all)
    .sort((left, right) => right.award_count - left.award_count
      || right.agency_count - left.agency_count
      || (Number(right.paid?.amount_usd) || 0) - (Number(left.paid?.amount_usd) || 0)
      || left.title.localeCompare(right.title));
  const pageCount = Math.max(1, Math.ceil(matched.length / VENDOR_DIRECTORY_PAGE_SIZE));
  const current = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), pageCount);
  const items = matched.slice((current - 1) * VENDOR_DIRECTORY_PAGE_SIZE, current * VENDOR_DIRECTORY_PAGE_SIZE)
    .map(({ agency_ids: _agencyIds, ...vendor }) => vendor);
  return {
    ...base,
    state: matched.length ? "available" : "empty",
    agency: selected,
    agency_label: selected ? agencyLabels.get(selected) : "",
    agencies,
    items,
    total_count: matched.length,
    // A broad name can match more companies than one page load reads.
    ...(base.query && !selected && browse.total_matches > browse.results.length ? { all_matches: browse.total_matches } : {}),
    page: current,
    page_count: pageCount,
    registered: registeredRows(reads.registered),
    as_of: vendorDate(browse.freshness?.as_of || browse.freshness?.generated_at),
  };
}

/** The object the semantic XML view serializes; the HTML renders the same view. */
export function vendorDirectoryXmlPayload(view) {
  return {
    schema: view.schema,
    name: view.name,
    state: view.state,
    query: view.query,
    agency: view.agency_label || "",
    total_count: view.total_count,
    page: view.page,
    page_count: view.page_count,
    as_of: view.as_of || "",
    items: view.items,
    registered: view.registered,
  };
}

/** The object the vendor page's semantic XML view serializes. */
export function vendorPageXmlPayload(view) {
  return {
    schema: view.schema,
    name: view.name,
    state: view.state,
    stem: view.stem,
    total_count: view.rows.length,
    total_matches: view.total_matches ?? view.rows.length,
    registered_total: view.registered_total ?? null,
    award_total: view.award_total ?? null,
    as_of: view.as_of || "",
    ...(view.payments ? { city_payments: view.payments } : {}),
    ...(view.contract_record ? { contract_record: view.contract_record } : {}),
    ...(view.corporate_entity ? { corporate_entity: view.corporate_entity } : {}),
    ...(view.checkbook_spending ? { checkbook_spending: view.checkbook_spending } : {}),
    ...(view.checkbook_mwbe ? { checkbook_mwbe: view.checkbook_mwbe } : {}),
    ...(view.doing_business ? { doing_business: view.doing_business } : {}),
    ...(view.campaign_finance ? { campaign_finance: view.campaign_finance } : {}),
    ...(view.name_match ? { name_match: view.name_match } : {}),
    ...(view.lobbying ? { lobbying: view.lobbying } : {}),
    ...(view.council_funding ? { council_funding: view.council_funding } : {}),
    ...(view.state_lobbying ? { state_lobbying: view.state_lobbying } : {}),
    ...(view.fundraising ? { fundraising: view.fundraising } : {}),
    ...(view.corporate_age ? { corporate_age: view.corporate_age } : {}),
    ...(view.shared_process_address ? { shared_process_address: view.shared_process_address } : {}),
    agencies: (view.agencies || []).map((entry) => ({ name: entry.name, count: entry.count })),
    items: view.rows.map((row) => ({
      id: row.id,
      title: row.title,
      agency: row.agency_name,
      stage: row.stage_label,
      amount: row.amount,
      ...(row.paid_amount != null ? { paid_amount: row.paid_amount } : {}),
      date: row.date,
      href: row.href,
    })),
  };
}

// ── Pages ────────────────────────────────────────────────────────────────

function directoryHref({ query = "", agency = "", page = 1 } = {}) {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (agency) params.set("agency", agency);
  if (page > 1) params.set("page", String(page));
  const search = params.toString();
  return `/vendors/${search ? `?${search}` : ""}`;
}

function renderSearch(view) {
  const options = [`<option value="">All agencies</option>`]
    .concat(view.agencies.map((entry) => `<option value="${esc(entry.id)}"${entry.id === view.agency ? " selected" : ""}>${esc(entry.label)}</option>`))
    .join("");
  const clear = view.query || view.agency
    ? `<a class="vendor-directory-clear" href="/vendors/">Clear filters</a>`
    : "";
  return `<form class="cap-filter-bar vendor-directory-search" method="get" action="/vendors/" role="search"><label class="vendor-directory-field">Vendor name <input type="search" name="q" value="${esc(view.query)}" maxlength="${QUERY_MAX}" autocomplete="off"></label><label class="vendor-directory-field">Agency <select name="agency">${options}</select></label><button type="submit" class="cap-button">Search</button>${clear}</form>`;
}

function awardFact(countValue) {
  if (!countValue) return "";
  return `${plural(countValue, "award")} we could match to this vendor`;
}

function renderVendorItem(item) {
  const facts = [
    item.paid ? `City paid ${vendorMoney(Number(item.paid.amount_usd))} in fiscal ${item.paid.fiscal_year}${item.paid.complete ? "" : " so far"}` : "",
    awardFact(item.award_count),
    item.agency_count ? plural(item.agency_count, "agency", "agencies") : "",
    !item.award_count && item.contract_record_count ? plural(item.contract_record_count, "contract record") : "",
  ].filter(Boolean);
  return recordCardHTML({
    id: item.id,
    kind: "record",
    kindLabel: "Vendor",
    title: item.title,
    href: item.href,
    facts,
  }, {
    esc,
    className: "vendor-directory-row",
    headingClassName: "cap-row-title",
    attributes: ` data-entity-ref="${esc(item.id)}"`,
  });
}

function renderRegisteredItem(item) {
  return recordCardHTML({
    id: item.stem,
    kind: "record",
    kindLabel: "Vendor",
    title: item.title,
    href: item.href,
    facts: [item.contract_count ? plural(item.contract_count, "registered contract") : "", vendorMoney(item.value)].filter(Boolean),
  }, {
    esc,
    className: "vendor-directory-row vendor-directory-registered",
    headingClassName: "cap-row-title",
  });
}

function renderPagination(view) {
  if (view.page_count <= 1) return "";
  const filters = { query: view.query, agency: view.agency };
  const previous = view.page > 1 ? `<a href="${esc(directoryHref({ ...filters, page: view.page - 1 }))}" rel="prev">Previous ${VENDOR_DIRECTORY_PAGE_SIZE}</a>` : "<span></span>";
  const next = view.page < view.page_count ? `<a href="${esc(directoryHref({ ...filters, page: view.page + 1 }))}" rel="next">Next ${VENDOR_DIRECTORY_PAGE_SIZE}</a>` : "";
  return `<nav class="cap-pagination" aria-label="Vendor pages">${previous}<span>Page ${count(view.page)} of ${count(view.page_count)}</span>${next}</nav>`;
}

function directoryLede(view) {
  if (view.state === "unavailable") return "";
  const scope = [view.query ? `matching “${view.query}”` : "", view.agency_label ? `with ${view.agency_label}` : ""].filter(Boolean).join(" ");
  if (view.query) {
    return `${view.all_matches ? `${count(view.total_count)} of ${plural(view.all_matches, "vendor")}` : plural(view.total_count, "vendor")} ${scope}`;
  }
  return `${plural(view.total_count, "vendor")} with matched award notices${scope ? ` ${scope}` : ""}`;
}

function directoryBody(view) {
  const lede = directoryLede(view);
  const header = `<header class="cap-header"><div><h1>${esc(view.name)}</h1>${lede ? `<p class="cap-subtitle">${esc(lede)}</p>` : ""}</div></header>`;
  if (view.state === "unavailable") {
    return `${header}${renderSearch(view)}<p class="vendor-state">The vendor directory could not be read. <a href="/vendors/">Reload this page</a> to try again.</p>`;
  }
  const ranked = view.state === "available"
    ? `<section class="vendor-directory-section" aria-labelledby="vendor-awards"><h2 id="vendor-awards">${view.query || view.agency ? "Matching vendors" : "Most matched awards"}</h2><ol class="cap-list vendor-directory-list">${view.items.map(renderVendorItem).join("")}</ol>${renderPagination(view)}</section>`
    : `<p class="vendor-state">No vendors match these filters. <a href="/vendors/">Clear filters</a> to see every vendor.</p>`;
  const registered = view.registered.length
    ? `<section class="vendor-directory-section" aria-labelledby="vendor-registered"><h2 id="vendor-registered">Largest registered value</h2><ol class="cap-list vendor-directory-list">${view.registered.map(renderRegisteredItem).join("")}</ol></section>`
    : "";
  const asOf = view.as_of ? ` As of ${esc(humanDateText(view.as_of))}.` : "";
  const provenance = `<aside class="vendor-provenance" aria-label="Sources"><p>Vendors are grouped by the name published in City Record award notices. Registered values are Checkbook contract registrations.${view.items.some((item) => item.paid) ? " Amounts the City paid are Checkbook payments. They are not contract values." : ""}${asOf}</p></aside>`;
  return `${header}${renderSearch(view)}${ranked}${registered}${provenance}`;
}

export function renderVendorDirectoryPage(view, options = {}) {
  const { currentHref = "" } = options;
  if (!view || view.schema !== VENDOR_DIRECTORY_SCHEMA) return "";
  const filters = { query: view.query, agency: view.agency, page: view.page };
  const xmlSearch = new URLSearchParams(directoryHref(filters).split("?")[1] || "");
  xmlSearch.set("format", "xml");
  return renderCapabilityPageShell({
    route: "/vendors/",
    title: "Vendors",
    description: "Vendors with matched award notices, and the registered value of their contracts.",
    capabilityRef: "organizations.browse@1",
    activeNav: "browse",
    canonicalHref: `https://cityscroll.org${directoryHref(filters)}`,
    currentHref,
    externalReturn: externalReturnSpec(currentHref, options),
    bodyHtml: `<div class="vendor-directory" data-vendor-directory-state="${esc(view.state)}">${directoryBody(view)}</div>`,
    xmlHref: `/vendors/?${xmlSearch.toString()}`,
  });
}

/** The exact payment record the page was made from, and the build that made the page. */
function provenanceMeta(view, buildCommit) {
  const input = String(view.payments?.record?.sha256 || "");
  if (!/^[0-9a-f]{64}$/.test(input)) return "";
  const build = /^[0-9a-f]{40}$/.test(String(buildCommit || "")) ? `\n  <meta name="build-commit" content="${buildCommit}">` : "";
  return `\n  <meta name="input-sha256" content="${input}">${build}`;
}

/** Payments come first when the City has paid the company, then its contract record, then its contracts. */
function vendorPageSections(view) {
  const facts = `${renderVendorCorporateEntity(view)}${renderVendorEvidence(view)}`;
  const contractRecord = view.contract_record ? renderVendorContractRecord(view.contract_record, { contractsListFollows: true }) : "";
  return view.payments
    ? `${renderVendorPayments(view.payments)}${contractRecord}${renderVendorContracts(view)}${facts}`
    : `${renderVendorKpis(view)}${facts}${contractRecord}${renderVendorContracts(view)}`;
}

/**
 * @param {object} view from buildVendorDocumentView (site/vendor_document.mjs)
 */
export function renderVendorCapabilityPage(view, options = {}) {
  const { currentHref = "" } = options;
  if (!view || view.schema !== VENDOR_DOCUMENT_SCHEMA) return "";
  const contractsText = view.state === "available"
    ? `${vendorSubtitle(view)} published under the vendor name ${view.name}.`
    : `Contracts and awards published under the vendor name ${view.name}.`;
  const description = view.payments ? `${view.name}: ${vendorPaidText(view.payments)}` : contractsText;
  const body = view.state === "available"
    ? `${vendorPageSections(view)}${renderVendorProvenance(view)}${renderHowThisComparesSection(options.howThisCompares || view.how_this_compares || {})}${renderConnectedRecordsSection({
      links: options.reviewedLinks || view.reviewed_links || null,
      subjectRef: options.subjectRef || view.subject_ref || null,
      pagePath: view.canonical_href,
    })}${renderVendorCiteOrReproduce(view)}`
    : `${view.payments ? renderVendorPayments(view.payments) : ""}${view.contract_record ? renderVendorContractRecord(view.contract_record) : ""}${renderVendorEvidence(view)}${renderVendorStateBody(view)}`;
  return renderCapabilityPageShell({
    route: view.canonical_href,
    title: `${view.name} · Vendor`,
    description,
    capabilityRef: "contracts.browse@1",
    activeNav: "browse",
    canonicalHref: `https://cityscroll.org${view.canonical_href}`,
    currentHref,
    fallbackBackHref: "/vendors/",
    fallbackBackLabel: "All vendors",
    externalReturn: externalReturnSpec(currentHref, options),
    extraHeadHtml: `${provenanceMeta(view, options.buildCommit)}${view.state === "available" ? '\n  <script type="module" src="/cite_or_reproduce_client.mjs"></script>' : ""}`,
    bodyHtml: `<div class="vendor-document" data-civic-object-kind="vendor" data-vendor-stem="${esc(view.stem)}" data-vendor-state="${esc(view.state)}">${renderVendorHero(view)}${body}</div>`,
    xmlHref: `${view.canonical_href}?format=xml`,
  });
}

// ── Responses ────────────────────────────────────────────────────────────

const HTML_HEADERS = Object.freeze({ "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", Vary: "Accept" });
const XML_HEADERS = Object.freeze({ "Content-Type": "application/xml; charset=utf-8", "X-Content-Type-Options": "nosniff", Vary: "Accept" });
const OK_CACHE = "public, max-age=120, s-maxage=300, stale-while-revalidate=3600";

function respond(request, { html, xml, unavailable }) {
  const asXml = wantsSemanticXml(request);
  const status = unavailable ? 503 : 200;
  const headers = { ...(asXml ? XML_HEADERS : HTML_HEADERS), "Cache-Control": unavailable ? "no-store" : OK_CACHE };
  if (request.method === "HEAD") return new Response(null, { status, headers });
  return new Response(asXml ? xml() : html(), { status, headers });
}

export function vendorPageResponse(request, view, env = null, { buildCommit = "" } = {}) {
  return respond(request, {
    unavailable: view.state === "unavailable",
    html: () => renderVendorCapabilityPage(view, { currentHref: request.url, env, buildCommit }),
    xml: () => serializeCapabilityXml("contracts.browse@1", vendorPageXmlPayload(view), { route: view.canonical_href }),
  });
}

export async function handleVendorDirectory(request, env, ctx = null) {
  const url = new URL(request.url);
  const asXml = wantsSemanticXml(request);
  const edgeCache = request.method === "GET" && typeof caches !== "undefined" ? caches.default : null;
  let cacheKey = null;
  if (edgeCache) {
    const cacheUrl = new URL("/vendors/", url.origin);
    // Only the filters the directory reads. A fixed order keeps the edge key
    // stable without sorting the raw query string.
    for (const key of ["agency", "page", "q"]) {
      for (const value of url.searchParams.getAll(key)) cacheUrl.searchParams.append(key, value);
    }
    cacheUrl.searchParams.set("_fmt", asXml ? "xml" : "html");
    cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("Vary", "Accept");
      return new Response(cached.body, { status: cached.status, headers });
    }
  }
  const query = clean(url.searchParams.get("q"), QUERY_MAX);
  const agency = clean(url.searchParams.get("agency"), 200);
  const page = Number.parseInt(url.searchParams.get("page") || "1", 10);
  const reads = await readVendorDirectory(env, { query, agency, requestUrl: request.url });
  const view = buildVendorDirectoryView({ query, agency, page }, reads);
  const response = respond(request, {
    unavailable: view.state === "unavailable",
    html: () => renderVendorDirectoryPage(view, { currentHref: request.url, env }),
    xml: () => serializeCapabilityXml("organizations.browse@1", vendorDirectoryXmlPayload(view), { route: "/vendors/" }),
  });
  if (edgeCache && cacheKey && response.status === 200) {
    // Cache key already encodes _fmt=xml|html; omit Vary: Accept so Cloudflare caches.default stores it.
    const cacheHeaders = new Headers(response.headers);
    cacheHeaders.delete("Vary");
    const cacheable = new Response(response.clone().body, { status: response.status, headers: cacheHeaders });
    const putPromise = edgeCache.put(cacheKey, cacheable).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }
  return response;
}
