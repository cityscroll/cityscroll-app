// Canonical vendor document: /vendors/<name>/ rendered as one standalone page.
//
// The view is a pure projection of one `contracts.browse@1` result
// (capabilities/contracts.mjs), the capability that owns contract rows by
// vendor. The entity-dossier and entity-relationships capabilities publish
// canonical agencies and resolved entities only and answer `not_yet_public`
// for a vendor name, so they are not a source here. Identity is the published
// vendor name reduced to its stem (site/vendor_stem.mjs): a row belongs to the
// page only when its own vendor name has the same stem as the route. The
// browse filter is a substring match, so the stem check is what keeps a longer
// or different name out of the page.
//
// The document runs no script and makes no network request in the browser.

import { constellationLink } from "./affordance_grammar.mjs";
import {
  gateNodePageRender,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderDocumentContextBack,
  renderNodeActions,
  renderNodeFooter,
  renderNodeSection,
} from "./civic_document_chrome.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { normalizeProcurementTitle } from "./procurement_title_normalizer.mjs";
import { procurementVendorFollowHref } from "./procurement_document.mjs";
import { vendorFootprintScopeHref } from "./vendor_footprint.mjs";
import { vendorStem } from "./vendor_stem.mjs";

export const VENDOR_DOCUMENT_SCHEMA = "cityscroll.vendor_document.v1";
/** Rows requested from the capability and rows rendered inline. */
export const VENDOR_DOCUMENT_READ_LIMIT = 100;
export const VENDOR_DOCUMENT_INLINE_LIMIT = 40;
const CONTRACTS_READ_MODEL = "https://api.cityscroll.org/contracts";

const STAGE_LABEL = Object.freeze({
  registered_contract: "Registered",
  award: "Awarded",
  solicitation: "Solicited",
  plan: "Planned",
});
const STAGE_ORDER = Object.freeze(["registered_contract", "award", "solicitation", "plan"]);

const clean = (value, max = 300) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

/** Whole dollars; cents appear only when the amount has them, always as two digits. */
export function vendorMoney(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const whole = Number.isInteger(value);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(value);
}

/** `2026-12-02` or a full timestamp as `Dec 2, 2026`; anything else is dropped. */
export function vendorDate(value) {
  const text = clean(value, 40);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.valueOf())) return "";
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(date);
}

function stageEntry(stages, stage) {
  const entry = (Array.isArray(stages) ? stages : []).find((candidate) => candidate?.stage === stage);
  return entry?.status === "observed" ? entry : null;
}

function amountOf(entry) {
  return typeof entry?.amount === "number" && Number.isFinite(entry.amount) ? entry.amount : null;
}

function contractRow(result) {
  const fields = result?.fields || {};
  const id = clean(result?.procurement_id, 320);
  if (!id) return null;
  const stages = result.lifecycle_stages;
  const registered = stageEntry(stages, "registered_contract");
  const award = stageEntry(stages, "award");
  const stage = STAGE_ORDER.find((candidate) => stageEntry(stages, candidate)) || null;
  const lead = registered || award;
  const title = normalizeProcurementTitle(clean(fields.short_title, 400) || null, {
    pin: fields.pin,
    contract_id: fields.contract_id,
    request_id: fields.request_id,
  }).display_title || clean(fields.short_title, 400) || "Untitled contract";
  const agencyName = clean(fields.agency_name, 200);
  const agencyRef = agencyName ? entityRouteRef("agency", agencyName) : "";
  const noticeHref = Array.isArray(result?.compatibility?.city_record_notice_hrefs)
    ? clean(result.compatibility.city_record_notice_hrefs[0], 200)
    : "";
  return {
    id,
    href: clean(result?.compatibility?.canonical_href, 600) || `/procurements/${encodeURIComponent(id)}`,
    notice_href: /^\/notices\/[A-Za-z0-9_-]{1,80}$/.test(noticeHref) ? noticeHref : "",
    title,
    vendor_name: clean(fields.vendor_name, 200),
    agency_name: agencyName,
    agency_href: agencyRef ? entityHref({ ref: agencyRef, label: agencyName }) : "",
    stage,
    stage_label: stage ? STAGE_LABEL[stage] : "",
    amount: amountOf(lead) ?? (typeof fields.contract_amount === "number" ? fields.contract_amount : null),
    registered_amount: amountOf(registered),
    award_amount: amountOf(award),
    date: clean(lead?.date, 40) || null,
  };
}

function sortRows(rows) {
  return rows.sort((left, right) => {
    const byDate = String(right.date || "").localeCompare(String(left.date || ""));
    if (byDate) return byDate;
    return (right.amount || 0) - (left.amount || 0) || left.id.localeCompare(right.id);
  });
}

/**
 * @param {string} slug route segment, already decoded
 * @param {object|null} browse the `contracts.browse@1` result, or null when the read failed
 */
export function buildVendorDocumentView(slug, browse) {
  const stem = vendorStem(clean(slug, 320));
  if (stem.length < 3) return null;
  const base = {
    schema: VENDOR_DOCUMENT_SCHEMA,
    stem,
    canonical_href: `/vendors/${encodeURIComponent(stem)}/`,
    as_of: vendorDate(browse?.freshness?.as_of || browse?.freshness?.generated_at),
  };
  if (!browse || browse.availability === "unavailable" || !Array.isArray(browse.results)) {
    return { ...base, state: "unavailable", name: stem, rows: [] };
  }
  const seen = new Set();
  const rows = [];
  for (const result of browse.results) {
    const row = contractRow(result);
    if (!row || seen.has(row.id) || vendorStem(row.vendor_name) !== stem) continue;
    seen.add(row.id);
    rows.push(row);
  }
  sortRows(rows);
  const spellings = new Map();
  for (const row of rows) spellings.set(row.vendor_name, (spellings.get(row.vendor_name) || 0) + 1);
  const names = [...spellings.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([name]) => name);
  const agencies = new Map();
  for (const row of rows) {
    if (!row.agency_name) continue;
    const entry = agencies.get(row.agency_name) || { name: row.agency_name, href: row.agency_href, count: 0 };
    entry.count += 1;
    agencies.set(row.agency_name, entry);
  }
  const sum = (key) => {
    const present = rows.map((row) => row[key]).filter((value) => value != null);
    return present.length ? present.reduce((total, value) => total + value, 0) : null;
  };
  // A page past the read limit lists the newest rows and counts only what it
  // lists; the total is the capability's own match count for the filter.
  const truncated = Boolean(browse.pagination?.truncated);
  return {
    ...base,
    state: rows.length ? "available" : "empty",
    name: names[0] || stem,
    names,
    rows,
    truncated,
    total_matches: Number.isInteger(browse.total_matches) ? browse.total_matches : rows.length,
    registered_total: sum("registered_amount"),
    registered_count: rows.filter((row) => row.registered_amount != null).length,
    award_total: sum("award_amount"),
    award_count: rows.filter((row) => row.award_amount != null).length,
    agencies: [...agencies.values()].sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)),
  };
}

function plural(count, one, many = `${one}s`) {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function agencyLink(agency) {
  if (!agency.href) return `<span class="vendor-agency-pill">${esc(agency.name)}</span>`;
  return constellationLink({
    href: agency.href,
    label: agency.name,
    className: "vendor-agency-pill",
    attributes: { "data-pivot-target-kind": "agency" },
    signify: true,
    escape: esc,
  });
}

function renderContractRow(row) {
  const links = [
    constellationLink({
      href: row.href,
      label: row.title,
      className: "vendor-contract-link",
      attributes: { "data-pivot-target-kind": "procurement" },
      signify: true,
      escape: esc,
    }),
  ].join("");
  const agency = row.agency_name
    ? (row.agency_href
      ? constellationLink({ href: row.agency_href, label: row.agency_name, signify: true, escape: esc })
      : esc(row.agency_name))
    : "";
  const facts = [
    row.stage_label ? `<span class="vendor-stage" data-stage="${esc(row.stage)}">${esc(row.stage_label)}</span>` : "",
    row.amount != null ? `<span class="vendor-amount">${esc(vendorMoney(row.amount))}</span>` : "",
    row.date ? `<span class="vendor-date">${esc(vendorDate(row.date))}</span>` : "",
  ].filter(Boolean).join("");
  const notice = row.notice_href
    ? `<a class="vendor-notice-link" href="${esc(row.notice_href)}">City Record notice</a>`
    : "";
  return `<li class="node-record vendor-contract" data-procurement-id="${esc(row.id)}"><div class="node-record-main">${links}</div><div class="vendor-contract-meta">${agency ? `<span class="vendor-agency">${agency}</span>` : ""}${facts}${notice}</div></li>`;
}

function kpiTile(label, value, detail = "") {
  return `<div class="vendor-kpi"><dt>${esc(label)}</dt><dd class="vendor-kpi-value">${esc(value)}</dd>${detail ? `<dd class="vendor-kpi-detail">${esc(detail)}</dd>` : ""}</div>`;
}

function subtitle(view) {
  const count = view.truncated
    ? `Latest ${view.rows.length.toLocaleString("en-US")} of ${view.total_matches.toLocaleString("en-US")} contracts`
    : plural(view.rows.length, "contract");
  if (view.agencies.length === 1) return `${count} with ${view.agencies[0].name}`;
  if (view.agencies.length > 1) return `${count} across ${plural(view.agencies.length, "agency", "agencies")}`;
  return count;
}

function renderHero(view, currentHref) {
  const follow = procurementVendorFollowHref(view.name);
  const actions = follow
    ? renderNodeActions([{
      kind: "link",
      label: "Follow vendor",
      href: follow,
      primary: true,
      className: "civic-object-action",
      attrs: { "data-follow": "vendor", "data-name": view.name },
    }], { ariaLabel: "Vendor actions", extraClass: "civic-object-actions" })
    : "";
  const lede = view.state === "available" ? `<p class="node-lede">${esc(subtitle(view))}</p>` : "";
  return `<header class="node-hero civic-object-hero vendor-hero"><p class="node-kicker civic-object-kicker">Vendor</p><h1>${esc(view.name)}</h1>${lede}${actions}</header>`;
}

function renderBack(currentHref) {
  return renderDocumentContextBack({ fallbackHref: "/browse/contracts/", fallbackLabel: "Browse contracts", currentHref });
}

function renderKpis(view) {
  const tiles = [];
  if (view.registered_total != null) tiles.push(kpiTile("Registered total", vendorMoney(view.registered_total), plural(view.registered_count, "contract")));
  if (view.award_total != null) tiles.push(kpiTile("Awards total", vendorMoney(view.award_total), plural(view.award_count, "award")));
  if (view.agencies.length) tiles.push(kpiTile("Agencies", view.agencies.length.toLocaleString("en-US")));
  if (!tiles.length) return "";
  const pills = view.agencies.length
    ? `<ul class="vendor-agency-list" aria-label="Agencies">${view.agencies.map((agency) => `<li>${agencyLink(agency)}<span class="vendor-agency-count">${esc(agency.count.toLocaleString("en-US"))}</span></li>`).join("")}</ul>`
    : "";
  return `<section class="vendor-summary" aria-label="Vendor totals"><dl class="vendor-kpis">${tiles.join("")}</dl>${pills}</section>`;
}

function renderContracts(view) {
  const shown = view.rows.slice(0, VENDOR_DOCUMENT_INLINE_LIMIT);
  const more = view.rows.length > shown.length || view.truncated
    ? (() => {
      const href = vendorFootprintScopeHref(entityRouteRef("vendor", view.stem), "awards");
      return href
        ? `<p class="vendor-more"><a href="${esc(href)}">Browse all ${esc(view.total_matches.toLocaleString("en-US"))} matching contracts</a></p>`
        : "";
    })()
    : "";
  return renderNodeSection({
    heading: "Contracts and awards",
    headingId: "vendor-contracts",
    extraClass: "vendor-contracts",
    exportClass: "vendor_contracts",
    body: `<ul class="node-record-list vendor-contract-list">${shown.map(renderContractRow).join("")}</ul>${more}`,
  });
}

const SOURCE_LINE = "City Record award notices, PASSPort Public contracts and Checkbook contracts";

function renderProvenance(view) {
  const spellings = (view.names || []).length > 1
    ? ` Published spellings: ${view.names.map(esc).join("; ")}.`
    : "";
  const asOf = view.as_of ? ` As of ${esc(view.as_of)}.` : "";
  return `<aside class="vendor-provenance" aria-label="Sources"><p>Contracts are grouped by the vendor name as published.${spellings} Sources: ${SOURCE_LINE}.${asOf}</p></aside>`;
}

function renderStateBody(view) {
  if (view.state === "unavailable") {
    return renderNodeSection({
      body: `<p class="vendor-state">Contract records for this vendor could not be read. <a href="${esc(view.canonical_href)}">Reload this page</a> to try again.</p>`,
      extraClass: "vendor-contracts",
    });
  }
  return renderNodeSection({
    body: `<p class="vendor-state">No contracts match this vendor name. <a href="/browse/contracts/">Browse contracts</a> to search by another name.</p>`,
    extraClass: "vendor-contracts",
  });
}

export function renderVendorDocument(view, { currentHref = "" } = {}) {
  if (!view || view.schema !== VENDOR_DOCUMENT_SCHEMA) return "";
  const canonical = `https://cityscroll.org${view.canonical_href}`;
  const description = view.state === "available"
    ? `${subtitle(view)} published under the vendor name ${view.name}.`
    : `Contracts and awards published under the vendor name ${view.name}.`;
  const body = view.state === "available"
    ? `${renderKpis(view)}${renderContracts(view)}${renderProvenance(view)}`
    : renderStateBody(view);
  return gateNodePageRender(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(view.name)} · Vendor · CityScroll</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}"><meta property="og:title" content="${esc(`${view.name} · CityScroll`)}"><meta property="og:url" content="${esc(canonical)}">${renderCivicDocumentAssets("/")}</head><body class="vendor-route"><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: "browse", surfaceClass: "vendor-document-mast" })}<main id="main" class="node-document vendor-document" tabindex="-1" data-node-document="1" data-civic-object-kind="vendor" data-vendor-stem="${esc(view.stem)}" data-vendor-state="${esc(view.state)}">${renderBack(currentHref)}${renderHero(view, currentHref)}${body}</main>${renderNodeFooter()}</body></html>`);
}

/**
 * The browse filter is a plain lower-cased substring on the published vendor
 * name, while a vendor route is a stem that has dropped suffixes and
 * punctuation. A stem whose words are all two or more letters is a substring of
 * every name it stems from; a one-letter word is what a dropped apostrophe or
 * ampersand leaves behind, so the longest word narrows the read instead. The
 * document keeps only rows whose own stem equals the route.
 */
export function vendorContractsFilter(stem) {
  if (/^[A-Z0-9]{2,}(?: [A-Z0-9]{2,})*$/.test(stem)) return stem;
  return stem.split(/\s+/).sort((left, right) => right.length - left.length)[0] || stem;
}

export async function readVendorContracts(env, stem) {
  const origin = String(env?.CONTRACTS_READ_MODEL || CONTRACTS_READ_MODEL).replace(/\/$/, "");
  const url = new URL(origin);
  url.searchParams.set("vendor", vendorContractsFilter(stem));
  url.searchParams.set("limit", String(VENDOR_DOCUMENT_READ_LIMIT));
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.capability_reference === "contracts.browse@1" ? body : null;
  } catch {
    return null;
  }
}
