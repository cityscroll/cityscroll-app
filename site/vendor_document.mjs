// Canonical vendor view: /vendors/<name>/ projected from one Contracts read.
// The page itself is composed in site/vendor_capability_page.mjs inside the
// shared capability shell; this module owns the read, the stem identity, the
// row projection and the fragments the page is built from.
//
// The view is a pure projection of the vendor-scoped `contracts.browse@1` response
// (capabilities/contracts.mjs), the capability that owns contract rows by
// vendor. The entity-dossier and entity-relationships capabilities publish
// canonical agencies and resolved entities only and answer `not_yet_public`
// for a vendor name, so they are not a source here. Identity is the published
// vendor name reduced to its stem (site/vendor_stem.mjs): a row belongs to the
// page only when its own vendor name has the same stem as the route. The
// browse filter is a substring match, so the stem check is what keeps a longer
// or different name out of the page.
//
// The page runs no script and makes no network request in the browser.

import { sha256Hex } from "../worker/src/lib/civic_time.mjs";
import { resolveAgencyIdentity } from "./agency_identity.mjs";
import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import { renderNodeActions, renderNodeSection } from "./civic_document_chrome.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { normalizeProcurementTitle } from "./procurement_title_normalizer.mjs";
import { procurementVendorFollowHref } from "./procurement_document.mjs";
import { vendorFootprintScopeHref } from "./vendor_footprint.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { CONTRACT_VALUE_NOTE, renderVendorPaidLede, vendorPaymentsOf } from "./vendor_payments_section.mjs";
import { vendorContractRecordOf } from "./vendor_contract_record_section.mjs";
import { vendorStem, vendorStemMatchKey } from "./vendor_stem.mjs";
import { lookupRelationship, sharedAddressHref } from "./nys_vendor_relationship.mjs";
import { formatHumanDate, humanDateText } from "./human_date.mjs";

// The committed file is a conformance stub. Live pages prime this with the
// R2-served lookup for one synchronous render, then the slot clears.
let defaultDosVendorLookup = null;

export function primeVendorDosLookup(lookup) {
  defaultDosVendorLookup = lookup && typeof lookup === "object" ? lookup : null;
}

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

/** A published date in words. Unreadable values are dropped, never shown as written. */
export function vendorDate(value) {
  return formatHumanDate(clean(value, 40));
}

function publishedPurpose(fields) {
  return clean(fields?.purpose || fields?.contract_purpose || fields?.prime_contract_purpose, 400);
}

/** Purpose is the title when the source published one. The code stays a label, and is the title only when no purpose was published. */
function contractTitleParts(fields) {
  const code = normalizeProcurementTitle(clean(fields?.short_title, 400) || null, {
    pin: fields?.pin,
    contract_id: fields?.contract_id,
    request_id: fields?.request_id,
  }).display_title || clean(fields?.short_title, 400);
  const purpose = publishedPurpose(fields);
  if (purpose && purpose !== code) return { title: purpose, code: code || "" };
  return { title: purpose || code || "Untitled contract", code: "" };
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
  const titled = contractTitleParts(fields);
  const agencyName = clean(fields.agency_name, 200);
  const agencyRef = agencyName ? entityRouteRef("agency", agencyName) : "";
  const noticeHref = Array.isArray(result?.compatibility?.city_record_notice_hrefs)
    ? clean(result.compatibility.city_record_notice_hrefs[0], 200)
    : "";
  return {
    id,
    contract_id: clean(fields.contract_id, 320) || null,
    href: clean(result?.compatibility?.canonical_href, 600) || `/procurements/${encodeURIComponent(id)}`,
    notice_href: /^\/notices\/[A-Za-z0-9_-]{1,80}$/.test(noticeHref) ? noticeHref : "",
    title: titled.title,
    code: titled.code,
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
 * Resolve one NY Department of State corporate entity record for a vendor stem.
 * Strict link-not-merge policy: only `one_match` with exactly one record
 * renders; `several_matches` and `candidates_only` remain unlinked (null).
 */
export function resolveVendorCorporateEntity(stem, dosLookup = defaultDosVendorLookup) {
  if (dosLookup && dosLookup === defaultDosVendorLookup) defaultDosVendorLookup = null;
  const matchKey = vendorStemMatchKey(clean(stem, 320));
  if (!matchKey || !Array.isArray(dosLookup?.matches)) return null;
  const entry = dosLookup.matches.find((candidate) => (
    candidate?.status === "one_match"
    && Array.isArray(candidate.records)
    && candidate.records.length === 1
    && vendorStemMatchKey(clean(candidate.stem, 320)) === matchKey
  ));
  const record = entry?.records?.[0];
  if (!record || !clean(record.register_record_id, 80) || !clean(record.name, 240)) return null;
  const sourceUrl = clean(record.source_url, 400);
  return {
    dos_id: clean(record.register_record_id, 80),
    legal_name: clean(record.name, 240),
    entity_type: clean(record.entity_type, 160) || null,
    status: clean(record.status, 60) || null,
    jurisdiction: clean(record.published?.jurisdiction, 120) || null,
    county: clean(record.published?.county, 120) || null,
    filing_date: vendorDate(record.published?.initial_dos_filing_date) || null,
    address: clean(record.address?.text, 300) || null,
    source_url: /^https:\/\//i.test(sourceUrl) ? sourceUrl : null,
  };
}

/** The agencies behind these contracts, most contracts first. One agency printed two ways is one agency. */
function countAgencies(rows) {
  const agencies = new Map();
  for (const row of rows) {
    if (!row.agency_name) continue;
    const identity = resolveAgencyIdentity(row.agency_name);
    const key = identity.matched ? identity.canonical_id : row.agency_name;
    const entry = agencies.get(key) || { name: identity.matched ? identity.canonical_name : row.agency_name, href: row.agency_href, count: 0 };
    entry.count += 1;
    agencies.set(key, entry);
  }
  return [...agencies.values()].sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
}

function addAgencyAmount(agencies, agency, key, amount) {
  if (!Number.isFinite(amount)) return;
  const label = clean(agency) || null;
  const identity = label ? resolveAgencyIdentity(label) : null;
  const keyForAgency = identity?.matched ? identity.canonical_id : label;
  const entry = agencies.get(keyForAgency) || {
    agency: identity?.matched ? identity.canonical_name : label,
    award_amount: null,
    registered_amount: null,
    paid_amount: null,
  };
  entry[key] = (Math.round((entry[key] ?? 0) * 100) + Math.round(amount * 100)) / 100;
  agencies.set(keyForAgency, entry);
}

function withVendorEvidence(view, evidence) {
  if (evidence?.schema !== "cityscroll.vendor_evidence.v1" || evidence.stem !== view.stem) return view;
  const payments = evidence.payments;
  const paidByContract = new Map((payments?.by_contract || []).map((row) => [row.contract_id, row.paid_amount]));
  const rows = view.rows.map((row) => {
    const paid = paidByContract.get(row.contract_id);
    return Number.isFinite(paid) ? { ...row, paid_amount: paid } : row;
  });

  const agencies = new Map();
  // The page's own payment table covers every agency, so the older partial
  // breakdown is shown only for a company with no published total.
  if (payments && !view.payments) {
    for (const row of rows) {
      const agency = row.agency_name || null;
      addAgencyAmount(agencies, agency, "award_amount", row.award_amount);
      addAgencyAmount(agencies, agency, "registered_amount", row.registered_amount);
    }
    for (const row of payments.by_agency) addAgencyAmount(agencies, row.agency, "paid_amount", row.paid_amount);
  }
  return {
    ...view,
    rows,
    ...(payments && agencies.size ? { checkbook_spending: {
      as_of: vendorDate(payments.as_of),
      fiscal_years: payments.fiscal_years,
      agencies: [...agencies.values()].sort((a, b) => (a.agency || "").localeCompare(b.agency || "")),
      source_url: "https://www.checkbooknyc.com/",
    } } : {}),
    ...(evidence.mwbe_categories?.length ? { checkbook_mwbe: {
      categories: evidence.mwbe_categories,
      source_url: "https://www.checkbooknyc.com/",
    } } : {}),
    ...(evidence.doing_business ? { doing_business: evidence.doing_business } : {}),
    ...(evidence.campaign_finance ? { campaign_finance: evidence.campaign_finance } : {}),
    ...(evidence.lobbying ? {
      lobbying: evidence.lobbying,
      ...(evidence.lobbying.match_label ? { name_match: evidence.lobbying.match_label } : {}),
    } : {}),
    ...(evidence.council_funding ? { council_funding: evidence.council_funding } : {}),
    ...(evidence.state_lobbying ? { state_lobbying: evidence.state_lobbying } : {}),
    ...(evidence.fundraising ? { fundraising: evidence.fundraising } : {}),
    ...(evidence.corporate_age ? { corporate_age: evidence.corporate_age } : {}),
    ...(evidence.shared_process_address ? { shared_process_address: evidence.shared_process_address } : {}),
  };
}

/**
 * @param {string} slug route segment, already decoded
 * @param {object|null} browse the `contracts.browse@1` result, or null when the read failed
 * @param {{ dosLookup?: object|null }} [options]
 */
export function buildVendorDocumentView(slug, browse, options = {}) {
  const stem = vendorStem(clean(slug, 320));
  if (stem.length < 3) return null;
  const corporateEntity = resolveVendorCorporateEntity(
    stem,
    options.dosLookup === undefined ? defaultDosVendorLookup : options.dosLookup,
  );
  const base = {
    schema: VENDOR_DOCUMENT_SCHEMA,
    stem,
    canonical_href: `/vendors/${encodeURIComponent(stem)}/`,
    as_of: vendorDate(browse?.freshness?.as_of || browse?.freshness?.generated_at),
    corporate_entity: corporateEntity,
    payments: vendorPaymentsOf(browse),
    contract_record: vendorContractRecordOf(browse),
  };
  if (!browse || browse.availability === "unavailable" || !Array.isArray(browse.results)) {
    return { ...base, state: "unavailable", name: stem, rows: [] };
  }
  const projectEvidence = (view) => withVendorEvidence(view, browse.vendor_evidence);
  const matchKey = vendorStemMatchKey(stem);
  const seen = new Set();
  const rows = [];
  for (const result of browse.results) {
    const row = contractRow(result);
    if (!row || seen.has(row.id) || vendorStemMatchKey(row.vendor_name) !== matchKey) continue;
    seen.add(row.id);
    rows.push(row);
  }
  sortRows(rows);
  const spellings = new Map();
  for (const row of rows) spellings.set(row.vendor_name, (spellings.get(row.vendor_name) || 0) + 1);
  const names = [...spellings.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([name]) => name);
  const sum = (key) => {
    const present = rows.map((row) => row[key]).filter((value) => value != null);
    return present.length ? present.reduce((total, value) => total + value, 0) : null;
  };
  const fallback = !rows.length ? registeredFallbackGroup(browse.registered_fallback, matchKey) : null;
  if (fallback) {
    const sampleRows = fallback.contract_sample.map((sample) => {
      const agencyName = sample.agency_name || "";
      const agencyRef = agencyName ? entityRouteRef("agency", agencyName) : "";
      const agencyHref = agencyRef ? entityHref({ ref: agencyRef, label: agencyName }) : "";
      return {
        id: sample.id,
        contract_id: sample.id,
        href: sample.href || `/browse/contracts/?mode=award&ap_contract_id=${encodeURIComponent(sample.id)}`,
        notice_href: "",
        title: sample.title || `Registered contract ${sample.id}`,
        vendor_name: fallback.label,
        agency_name: agencyName,
        agency_href: agencyHref,
        stage: "registered_contract",
        stage_label: STAGE_LABEL.registered_contract,
        amount: sample.amount,
        registered_amount: sample.amount,
        award_amount: null,
        date: sample.date,
      };
    });
    return projectEvidence({
      ...base,
      as_of: fallback.as_of || base.as_of,
      state: "available",
      name: fallback.label,
      names: [fallback.label],
      rows: sampleRows,
      truncated: fallback.contract_count > sampleRows.length,
      total_matches: fallback.contract_count,
      registered_total: fallback.value,
      registered_count: fallback.amount_count,
      award_total: null,
      award_count: 0,
      agencies: countAgencies(sampleRows),
      browse_href: fallback.browse_href,
    });
  }
  // A page past the read limit lists the newest rows and counts only what it
  // lists; the total is the capability's own match count for the filter.
  const truncated = Boolean(browse.pagination?.truncated);
  return projectEvidence({
    ...base,
    state: rows.length ? "available" : browse.registered_fallback_unavailable ? "unavailable" : "empty",
    name: names[0] || base.payments?.name || stem,
    names,
    rows,
    truncated,
    total_matches: Number.isInteger(browse.total_matches) ? browse.total_matches : rows.length,
    registered_total: sum("registered_amount"),
    registered_count: rows.filter((row) => row.registered_amount != null).length,
    award_total: sum("award_amount"),
    award_count: rows.filter((row) => row.award_amount != null).length,
    agencies: countAgencies(rows),
  });
}

function plural(count, one, many = `${one}s`) {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/**
 * One contract count for the lede and the registered-total tile.
 * A shorter list, or rows with no published registered amount, is a clause
 * on that count rather than a second number.
 */
export function vendorContractCountText(view) {
  const listed = view.rows.length;
  const matched = Number.isInteger(view.total_matches) && view.total_matches > listed
    ? view.total_matches
    : listed;
  const registered = Number.isInteger(view.registered_count) ? view.registered_count : listed;
  const clauses = [];
  if (matched > listed) {
    const gap = matched - listed;
    clauses.push(gap === 1
      ? "1 more matched contract is not listed here"
      : `${gap.toLocaleString("en-US")} more matched contracts are not listed here`);
  }
  if (view.registered_total != null && registered < listed) {
    const gap = listed - registered;
    clauses.push(gap === 1
      ? "1 has no published registered amount"
      : `${gap.toLocaleString("en-US")} have no published registered amount`);
  }
  const base = plural(listed, "contract");
  return clauses.length ? `${base}, ${clauses.join(", ")}` : base;
}

function agencyLink(agency) {
  if (!agency.href) return `<span class="vendor-agency-pill">${esc(agency.name)}</span>`;
  return constellationLink({
    href: agency.href,
    label: agency.name,
    className: "vendor-agency-pill",
    attributes: { "data-pivot-target-kind": "agency" },
    escape: esc,
  });
}

function renderContractRow(row) {
  const code = row.code && row.code !== row.title
    ? `<span class="vendor-contract-code">${esc(row.code)}</span>`
    : "";
  const links = [
    constellationLink({
      href: row.href,
      label: row.title,
      className: "vendor-contract-link",
      attributes: { "data-pivot-target-kind": "procurement" },
      escape: esc,
    }),
    code,
  ].join("");
  const agency = row.agency_name
    ? (row.agency_href
      ? constellationLink({ href: row.agency_href, label: row.agency_name, escape: esc })
      : esc(row.agency_name))
    : "";
  const facts = [
    row.stage_label ? `<span class="vendor-stage" data-stage="${esc(row.stage)}">${esc(row.stage_label)}</span>` : "",
    row.amount != null ? `<span class="vendor-amount">${esc(vendorMoney(row.amount))}</span>` : "",
    row.date ? `<span class="vendor-date">${esc(vendorDate(row.date))}</span>` : "",
    row.paid_amount != null ? `<span class="vendor-amount">Matched Checkbook payments ${esc(vendorMoney(row.paid_amount))}</span>` : "",
  ].filter(Boolean).join("");
  const notice = row.notice_href
    ? `<a class="vendor-notice-link" href="${esc(row.notice_href)}">City Record notice</a>`
    : "";
  return `<li class="node-record vendor-contract" data-procurement-id="${esc(row.id)}"><div class="node-record-main">${links}</div><div class="vendor-contract-meta">${agency ? `<span class="vendor-agency">${agency}</span>` : ""}${facts}${notice}</div></li>`;
}

function kpiTile(label, value, detail = "") {
  return `<div class="vendor-kpi"><dt>${esc(label)}</dt><dd class="vendor-kpi-value">${esc(value)}</dd>${detail ? `<dd class="vendor-kpi-detail">${esc(detail)}</dd>` : ""}</div>`;
}

export function vendorSubtitle(view) {
  const count = vendorContractCountText(view);
  if (view.agencies.length === 1) return `${count} with ${view.agencies[0].name}`;
  if (view.agencies.length > 1) return `${count} across ${plural(view.agencies.length, "agency", "agencies")}`;
  return count;
}

export function renderVendorHero(view) {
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
  const contracts = view.state === "available" ? `<p class="node-lede">${esc(vendorSubtitle(view))}</p>` : "";
  const lede = view.payments ? renderVendorPaidLede(view.payments) : contracts;
  const match = view.name_match ? `<p class="vendor-name-match">${esc(view.name_match)}</p>` : "";
  return `<header class="node-hero civic-object-hero vendor-hero"><p class="node-kicker civic-object-kicker">Vendor</p><h1>${esc(view.name)}</h1>${match}${lede}${actions}</header>`;
}

export function renderVendorKpis(view) {
  const tiles = [];
  if (view.registered_total != null) tiles.push(kpiTile(view.payments ? "Registered contract value" : "Registered total", vendorMoney(view.registered_total), vendorContractCountText(view)));
  if (view.award_total != null) tiles.push(kpiTile(view.payments ? "Award notice value" : "Awards total", vendorMoney(view.award_total), plural(view.award_count, "award")));
  if (view.agencies.length) tiles.push(kpiTile("Agencies", view.agencies.length.toLocaleString("en-US")));
  if (!tiles.length) return "";
  const pills = view.agencies.length
    ? `<ul class="vendor-agency-list" aria-label="Agencies">${view.agencies.map((agency) => `<li>${agencyLink(agency)}<span class="vendor-agency-count">${esc(agency.count.toLocaleString("en-US"))}</span></li>`).join("")}</ul>`
    : "";
  return `<section class="vendor-summary" aria-label="Vendor totals"><dl class="vendor-kpis">${tiles.join("")}</dl>${pills}</section>`;
}

export function renderVendorCorporateEntity(view) {
  const entity = view?.corporate_entity;
  if (!entity?.dos_id || !entity?.legal_name) return "";
  const facts = [
    ["Registered name", entity.legal_name],
    ["NY DOS ID", entity.dos_id],
    entity.entity_type ? ["Entity type", entity.entity_type] : null,
    entity.status ? ["Registry status", entity.status] : null,
    entity.filing_date ? ["Initial filing date", entity.filing_date] : null,
    entity.jurisdiction ? ["Jurisdiction", entity.county ? `${entity.jurisdiction} (${entity.county} County)` : entity.jurisdiction] : null,
    entity.address ? ["Service address", entity.address] : null,
  ].filter(Boolean);
  const rows = facts.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("");
  const source = entity.source_url
    ? `<p class="vendor-dos-source">${officialSourceLink({ href: entity.source_url, label: "NY Department of State registry", className: "node-source-link", escape: esc })}</p>`
    : "";
  return renderNodeSection({
    heading: "New York corporate registry",
    headingId: "vendor-corporate-entity",
    extraClass: "vendor-corporate-entity",
    attrs: { "data-vendor-dos-entity": "1", "data-dos-id": entity.dos_id },
    exportClass: "vendor_corporate_entity",
    body: `<dl class="vendor-dos-facts">${rows}</dl>${source}`,
  });
}

function vendorSource(record, label) {
  return officialSourceLink({ href: record.source_url, label, className: "node-source-link", escape: esc });
}

function countLabel(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function factLine(text) {
  return text ? `<p>${esc(text)}</p>` : "";
}

export function renderVendorLobbyingFilings(view) {
  const record = view?.lobbying;
  const years = Array.isArray(record?.years) ? record.years : [];
  if (!years.length) return "";
  const rows = years.map((year) => {
    const parts = [year.year];
    if (year.compensation != null) parts.push(`Reported compensation ${vendorMoney(year.compensation)}`);
    if (year.firms?.length) parts.push(year.firms.join("; "));
    return `<li class="node-record"><span>${esc(parts.join(" · "))}</span></li>`;
  }).join("");
  const agencies = record.agencies?.length ? `Agencies named in filings: ${record.agencies.join(", ")}` : "";
  const council = record.council_members_named ? "Council members named in filings" : "Council members not named in filings";
  const subjects = record.subjects?.length ? `Subjects: ${record.subjects.join(", ")}` : "";
  const span = record.first_year && record.last_year
    ? (record.first_year === record.last_year
      ? `Report year ${record.first_year}`
      : `Report years ${record.first_year}–${record.last_year}`)
    : "";
  return renderNodeSection({
    heading: "Lobbying filings",
    headingId: "vendor-lobbying-filings",
    extraClass: "vendor-lobbying-filings",
    exportClass: "vendor_lobbying_filings",
    attrs: { "data-vendor-lobbying": "1" },
    body: `<ul class="node-record-list">${rows}</ul>${factLine(agencies)}${factLine(council)}${factLine(subjects)}${factLine(span)}<p>${vendorSource(record, "Reported to the City Clerk")} · <a href="/browse/lobbying-awards/">Browse organizations with lobbying filings and awards</a></p>`,
  });
}

function councilAwardItem(award) {
  const parts = [`FY${award.fiscal_year}`];
  if (award.sponsor) parts.push(award.sponsor);
  if (award.amount != null) parts.push(vendorMoney(award.amount));
  if (award.agency) parts.push(award.agency);
  if (award.program) parts.push(award.program);
  return `<li class="node-record"><span>${esc(parts.join(" · "))}</span></li>`;
}

function councilYearBlock(year) {
  if (!year?.awards?.length) return "";
  const total = year.total != null ? ` · ${vendorMoney(year.total)}` : "";
  const awards = year.awards.map(councilAwardItem).join("");
  return `<h3>FY${esc(year.fiscal_year)}${esc(total)}</h3><ul class="node-record-list">${awards}</ul>`;
}

export function renderVendorCouncilFunding(view) {
  const record = view?.council_funding;
  const years = Array.isArray(record?.years) ? record.years : [];
  if (!years.length) return "";
  const groups = years.map(councilYearBlock).join("");
  if (!groups) return "";
  const older = record.older_year_count > 0
    ? factLine(`${countLabel(record.older_award_count)} awards in ${countLabel(record.older_year_count)} earlier fiscal years`)
    : "";
  return renderNodeSection({
    heading: "City Council funding",
    headingId: "vendor-council-funding",
    extraClass: "vendor-council-funding",
    exportClass: "vendor_council_funding",
    attrs: { "data-vendor-council-funding": "1" },
    body: `${groups}${older}<p>${vendorSource(record, "City Council expense funding")} · <a href="/browse/lobbying-awards/">Browse organizations with lobbying filings and awards</a></p>`,
  });
}

export const VENDOR_RELATIONSHIP_RELEASE_PATH = "data/nys_vendor_relationship_release.json";

export function renderVendorStateLobbying(view) {
  const record = view?.state_lobbying;
  if (!record?.reports) return "";
  const compensation = record.compensation != null ? ` · Reported compensation ${vendorMoney(record.compensation)}` : "";
  const municipal = record.municipal_procurement_reports > 0
    ? factLine(`${countLabel(record.municipal_procurement_reports)} reports name municipal procurement`)
    : "";
  const years = record.years?.length ? factLine(`Reporting years ${record.years.join(", ")}`) : "";
  return renderNodeSection({
    heading: "NY State lobbying reports",
    headingId: "vendor-state-lobbying",
    extraClass: "vendor-state-lobbying",
    exportClass: "vendor_state_lobbying",
    attrs: { "data-vendor-state-lobbying": "1" },
    body: `<p>${esc(countLabel(record.reports))} ${record.reports === 1 ? "bi-monthly report" : "bi-monthly reports"}${esc(compensation)}</p>${municipal}${years}<p>${vendorSource(record, "NY State lobbyist bi-monthly reports")}</p>`,
  });
}

export function renderVendorFundraising(view) {
  const record = view?.fundraising;
  if (!record?.reports) return "";
  const raised = record.total_raised != null ? factLine(`Reported amount raised ${vendorMoney(record.total_raised)}`) : "";
  return renderNodeSection({
    heading: "Fundraising and political consulting reports",
    headingId: "vendor-fundraising",
    extraClass: "vendor-fundraising",
    exportClass: "vendor_fundraising",
    attrs: { "data-vendor-fundraising": "1" },
    body: `<p>${esc(countLabel(record.reports))} ${record.reports === 1 ? "report" : "reports"}</p>${raised}<p>${vendorSource(record, "NYC lobbyist fundraising and political consulting reports")}</p>`,
  });
}

export function renderVendorFormationAge(view) {
  const record = view?.corporate_age;
  if (!record?.formation_date || record.days_before_award == null) return "";
  const windowNote = record.newly_formed_at_award
    ? " The filing date is on the award date or at most 122 days earlier."
    : "";
  const location = record.no_location_address ? " No location address is published on that record." : "";
  const id = record.dos_id ? ` Department of State ID ${record.dos_id}.` : "";
  return renderNodeSection({
    heading: "Corporate formation at award",
    headingId: "vendor-formation-age",
    extraClass: "vendor-formation-age",
    exportClass: "vendor_formation_age",
    attrs: { "data-vendor-formation-age": "1" },
    body: `<p>Formed ${esc(vendorDate(record.formation_date))}, ${esc(countLabel(record.days_before_award))} days before the award dated ${esc(vendorDate(record.award_date))}.${esc(windowNote)}${esc(location)}${esc(id)}</p><p>${vendorSource(record, "NY Department of State active corporations")}</p>`,
  });
}

export function renderVendorSharedAddress(view) {
  const record = view?.shared_process_address;
  if (!record?.address || !(record.cluster_size >= 2)) return "";
  const href = sharedAddressHref(record.address);
  return renderNodeSection({
    heading: "Shared service-of-process address",
    headingId: "vendor-shared-process-address",
    extraClass: "vendor-shared-process-address",
    exportClass: "vendor_shared_process_address",
    attrs: { "data-vendor-shared-address": "1" },
    body: `<p>${esc(record.address)} is the service-of-process address on ${esc(countLabel(record.cluster_size))} verified Department of State records.</p><p><a href="${esc(href)}">Organizations at this address</a> · ${vendorSource(record, "NY Department of State active corporations")}</p>`,
  });
}

export function renderVendorEvidence(view) {
  const spending = view.checkbook_spending;
  const years = spending?.fiscal_years.map((year) => `FY${year}`).join(", ");
  const paidRows = spending?.agencies.map((row) => {
    const facts = [
      ["Awards", row.award_amount],
      ["Registered", row.registered_amount],
      ["Paid", row.paid_amount],
    ].filter(([, amount]) => amount != null).map(([label, amount]) => `${label} ${vendorMoney(amount)}`);
    return `<li class="node-record"><strong>${esc(row.agency || "Agency not published")}</strong> <span>${esc(facts.join(" · "))}</span></li>`;
  }).join("");
  const money = spending ? renderNodeSection({
    heading: "Awards, registrations and payments by agency",
    headingId: "vendor-checkbook-spending",
    exportClass: "vendor_checkbook_spending",
    body: `<p>Awards and registrations come from this page’s contract records. Checkbook payments cover the matching payee${years ? ` in ${esc(years)}` : ""}${spending.as_of ? ` as of ${esc(humanDateText(spending.as_of))}` : ""}.</p><ul class="node-record-list">${paidRows}</ul><p>${vendorSource(spending, "Checkbook NYC spending")}</p>`,
  }) : "";
  const mwbe = view.checkbook_mwbe
    ? `<li><strong>M/WBE category in Checkbook contracts</strong> <span>${esc(view.checkbook_mwbe.categories.join(", "))}</span> · ${vendorSource(view.checkbook_mwbe, "Checkbook NYC contracts")}</li>`
    : "";
  const doing = view.doing_business
    ? `<li>${vendorSource(view.doing_business, "Doing Business Search record")} <span>${esc(view.doing_business.name)}${view.doing_business.start_date ? ` · Listed since ${esc(vendorDate(view.doing_business.start_date))}` : ""}</span></li>`
    : "";
  const cfb = view.campaign_finance
    ? `<li>${vendorSource(view.campaign_finance, "Campaign Finance Board contribution records")} <span>${esc(view.campaign_finance.name)} appears as a business contributor in City Council filings since 2021${view.campaign_finance.as_of ? ` as of ${esc(vendorDate(view.campaign_finance.as_of))}` : ""}.</span></li>`
    : "";
  const sources = mwbe || doing || cfb ? renderNodeSection({
    heading: "Certification and public filings",
    headingId: "vendor-public-filings",
    exportClass: "vendor_public_filings",
    body: `<ul class="node-record-list">${mwbe}${doing}${cfb}</ul>`,
  }) : "";
  return money + sources + renderVendorLobbyingFilings(view) + renderVendorCouncilFunding(view)
    + renderVendorStateLobbying(view) + renderVendorFundraising(view)
    + renderVendorFormationAge(view) + renderVendorSharedAddress(view);
}

export function renderVendorContracts(view) {
  const shown = view.rows.slice(0, VENDOR_DOCUMENT_INLINE_LIMIT);
  const folded = view.rows.slice(VENDOR_DOCUMENT_INLINE_LIMIT);
  const rest = folded.length
    ? `<details class="vendor-more"><summary>Show ${plural(folded.length, "more contract")}</summary><ul class="node-record-list vendor-contract-list">${folded.map(renderContractRow).join("")}</ul></details>`
    : "";
  const more = view.browse_href || view.truncated
    ? (() => {
      const href = view.browse_href || vendorFootprintScopeHref(entityRouteRef("vendor", view.stem), "awards");
      const label = view.browse_href ? "Browse registered contracts"
        : `Browse all ${view.total_matches.toLocaleString("en-US")} matching contracts`;
      return href
        ? `<p class="vendor-more"><a href="${esc(href)}">${esc(label)}</a></p>`
        : "";
    })()
    : "";
  return renderNodeSection({
    heading: "Contracts and awards",
    headingId: "vendor-contracts",
    extraClass: "vendor-contracts",
    exportClass: "vendor_contracts",
    body: `${view.payments ? `<p>${esc(vendorSubtitle(view))}. ${esc(CONTRACT_VALUE_NOTE)}</p>${renderVendorKpis(view)}` : ""}<ul class="node-record-list vendor-contract-list">${shown.map(renderContractRow).join("")}</ul>${rest}${more}`,
  });
}

const SOURCE_LINE = "City Record award notices, PASSPort Public contracts and Checkbook contracts";

export const VENDOR_SOURCE_LINE = SOURCE_LINE;

/**
 * The foot "Cite or reproduce" row. The vendor page has no record date of its
 * own and no as-of read, so it carries the citation and nothing else; the
 * retrieval date is the contracts read's own freshness (`view.as_of`).
 */
export function renderVendorCiteOrReproduce(view) {
  if (view?.state !== "available") return "";
  return renderCiteOrReproduce({
    name: view.name,
    source: { name: SOURCE_LINE, href: null },
    release: "",
    recordDate: null,
    retrievedText: view.as_of || "",
    url: `https://cityscroll.org${view.canonical_href}`,
    escape: esc,
  });
}

export function renderVendorProvenance(view) {
  const spellings = (view.names || []).length > 1
    ? ` Published spellings: ${view.names.map(esc).join("; ")}.`
    : "";
  const asOf = view.as_of ? ` As of ${esc(humanDateText(view.as_of))}.` : "";
  return `<aside class="vendor-provenance" aria-label="Sources"><p>Contracts are grouped by the vendor name as published.${spellings} Sources: ${SOURCE_LINE}.${asOf}</p></aside>`;
}

export function renderVendorStateBody(view) {
  if (view.state === "unavailable") {
    return renderNodeSection({
      body: `<p class="vendor-state">Contract records for this vendor could not be read. <a href="${esc(view.canonical_href)}">Reload this page</a> to try again.</p>`,
      extraClass: "vendor-contracts",
    });
  }
  if (view.contract_record) {
    return renderNodeSection({
      body: `<p class="vendor-state">No award notice or PASSPort contract is listed under this exact name. The contract record above is from Checkbook NYC. <a href="/browse/contracts/">Browse contracts</a> to search by another name.</p>`,
      extraClass: "vendor-contracts",
    });
  }
  return renderNodeSection({
    body: `<p class="vendor-state">No contracts match this vendor name. <a href="/browse/contracts/">Browse contracts</a> to search by another name.</p>`,
    extraClass: "vendor-contracts",
  });
}

/**
 * Pass the full vendor stem to `contracts.browse@1` (which folds punctuation
 * and possessive apostrophes identically) so multi-word names with dropped
 * apostrophes, initials, or ampersands are never truncated to a single common
 * word like `CHILDREN` or `CONSTRUCTION`.
 */
export function vendorContractsFilter(stem) {
  return clean(stem, 200);
}

function registeredFallbackGroup(raw, matchKey) {
  if (!raw || typeof raw !== "object") return null;
  const label = clean(raw.label, 200);
  if (!label || vendorStemMatchKey(label) !== matchKey) return null;
  const value = typeof raw.value === "number" && Number.isFinite(raw.value) ? raw.value : null;
  const contractCount = Number.isInteger(raw.contract_count) && raw.contract_count > 0 ? raw.contract_count : 0;
  if (!contractCount) return null;
  const sample = (Array.isArray(raw.contract_sample) ? raw.contract_sample : [])
    .map((item) => {
      const id = clean(item?.id, 120);
      const href = clean(item?.href, 600);
      const amount = typeof item?.amount === "number" && Number.isFinite(item.amount) ? item.amount : null;
      return id ? {
        id,
        href: href.startsWith("/") ? href : "",
        title: clean(item?.title || item?.short_title, 300),
        agency_name: clean(item?.agency_name || item?.agency, 200),
        amount,
        date: clean(item?.date || item?.registration_date || item?.registered_date, 40) || null,
      } : null;
    })
    .filter(Boolean);
  const drill = clean(raw.drill_through?.href, 600);
  return {
    label,
    value,
    contract_count: contractCount,
    amount_count: Number.isInteger(raw.amount_count) ? raw.amount_count : contractCount,
    contract_sample: sample,
    browse_href: drill.startsWith("/") ? drill : "",
    as_of: vendorDate(raw.as_of),
  };
}

// Lobbying-filing and City Council expense-funding sections for the canonical vendor
// document. All reads are supplied by the caller and resolve CityScroll-owned
// published files under site/data/; a missing file or shard leaves the section off.
export const LOBBYING_LINKS_PATH = "data/lobbying_filings/client_vendor_links.json";
export const LOBBYING_LINKS_SCHEMA = "cityscroll.lobbying_client_vendor_links.v1";
export const LOBBYING_SHARD_SCHEMA = "cityscroll.lobbying_filings_shard.v1";
export const LOBBYING_SOURCE_URL = "https://data.cityofnewyork.us/d/fmf3-knd8";
export const COUNCIL_FUNDING_SOURCE_URL = "https://rnd.council.nyc.gov/expense_funding/";
export const COUNCIL_FUNDING_VISIBLE_YEARS = 3;
const EXACT_VENDOR_STEM_METHOD = "vendor_stem_v1";
const SUBJECT_LABEL = Object.freeze({
  budget: "Budget",
  procurement: "Procurement",
  local_legislation: "Local legislation",
  real_property: "Real property",
  board_or_commission: "Board or commission",
  rule: "Rule",
  resolution: "Resolution",
  state_issue: "State issue",
  oversight_hearing: "Oversight hearing",
});

function shardHex(value) {
  return sha256Hex(String(value ?? "")).slice(0, 2);
}

export function lobbyingShardPath(orgKey) {
  return `data/lobbying_filings/shards/${shardHex(orgKey)}.json`;
}

export function councilFundingShardPath(stem) {
  return `data/council_expense_funding/org-${shardHex(stem)}.json`;
}

function text(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function compensationCents(value) {
  const raw = text(value).replace(/[$,\s]/g, "");
  if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  return Math.round(Number(raw) * 100);
}

function dollars(cents) {
  return Math.round(cents) / 100;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function rememberToken(bag, name, value) {
  const token = `|${value}|`;
  if (!value || bag[name].includes(token)) return;
  bag[name] += token;
}

function collectToken(names, name) {
  if (name && !names.includes(name)) names.push(name);
}

function sortedTokens(packed) {
  const names = [];
  for (const name of packed.split("|")) collectToken(names, name);
  names.sort(compareText);
  return names;
}

function encodeFiling(filing) {
  const bag = { agencies: "", subjects: "", council: "" };
  const targets = filing?.lobbyist_typed_targets || [];
  const periodicTargets = filing?.periodic_typed_targets || [];
  const subjects = filing?.lobbyist_subjects || [];
  const periodicSubjects = filing?.periodic_subjects || [];
  for (const target of targets) noteTarget(bag, target);
  for (const target of periodicTargets) noteTarget(bag, target);
  for (const subject of subjects) noteSubject(bag, subject);
  for (const subject of periodicSubjects) noteSubject(bag, subject);
  const cents = compensationCents(filing?.compensation_total);
  return [
    text(filing?.report_year),
    cents == null ? "" : String(cents),
    text(filing?.lobbyist_name),
    bag.agencies,
    bag.subjects,
    bag.council ? "1" : "0",
  ].join("\t");
}

function noteTarget(bag, target) {
  if (target?.kind === "agency") rememberToken(bag, "agencies", text(target.agency?.canonical_name));
  if (target?.kind === "council_member" && target.person) bag.council = "1";
}

function noteSubject(bag, subject) {
  rememberToken(bag, "subjects", SUBJECT_LABEL[subject?.key] || "");
}

function collectClientName(names, link) {
  if (link?.method === EXACT_VENDOR_STEM_METHOD && link.org_key === link.vendor_stem) return;
  const name = text(link?.lobbying_client_name);
  if (name && !names.includes(name)) names.push(name);
}

function matchLabel(links) {
  const names = [];
  for (const link of links) collectClientName(names, link);
  names.sort(compareText);
  return names.length ? `matched by name: ${names.join("; ")}` : null;
}

function mergeFilingLine(yearOrder, bag, line) {
  const [year, centsRaw, firm, agencies, subjects, council] = String(line || "").split("\t");
  if (!year) return;
  if (council === "1") bag.council = true;
  for (const agency of agencies.split("|")) rememberToken(bag, "agencies", agency);
  for (const subject of subjects.split("|")) rememberToken(bag, "subjects", subject);
  let entry = null;
  for (const candidate of yearOrder) {
    if (candidate.year === year) entry = candidate;
  }
  if (!entry) {
    entry = { year, cents: null, firms: [] };
    yearOrder.push(entry);
    if (!bag.first || compareText(year, bag.first) < 0) bag.first = year;
    if (!bag.last || compareText(year, bag.last) > 0) bag.last = year;
  }
  if (centsRaw) entry.cents = (entry.cents ?? 0) + Number(centsRaw);
  if (firm && !entry.firms.includes(firm)) entry.firms.push(firm);
}

function lobbyingFromFilings(filings, links) {
  const encoded = [];
  for (const filing of filings) encoded.push(encodeFiling(filing));
  return assembleLobbying(encoded, links);
}

function assembleLobbying(encoded, links) {
  const yearOrder = [];
  const bag = { agencies: "", subjects: "", council: false, first: "", last: "" };
  for (const line of encoded) mergeFilingLine(yearOrder, bag, line);
  if (!yearOrder.length) return null;
  yearOrder.sort((left, right) => compareText(right.year, left.year));
  return {
    source_url: LOBBYING_SOURCE_URL,
    match_label: matchLabel(links),
    first_year: bag.first,
    last_year: bag.last,
    council_members_named: bag.council,
    agencies: sortedTokens(bag.agencies),
    subjects: sortedTokens(bag.subjects),
    years: yearOrder.map((row) => ({
      year: row.year,
      compensation: row.cents == null ? null : dollars(row.cents),
      firms: row.firms,
    })),
  };
}

async function appendOrgFilings(readFile, filings, seen, link) {
  const orgKey = text(link?.org_key);
  if (!orgKey || seen.includes(orgKey)) return;
  seen.push(orgKey);
  const shard = await readFile(lobbyingShardPath(orgKey)).catch(() => null);
  const rows = shard?.schema === LOBBYING_SHARD_SCHEMA ? shard.organizations?.[orgKey] : null;
  if (!Array.isArray(rows)) return;
  for (const row of rows) filings.push(row);
}

async function lobbyingForVendor(readFile, stem) {
  const linksDoc = await readFile(LOBBYING_LINKS_PATH).catch(() => null);
  if (linksDoc?.schema !== LOBBYING_LINKS_SCHEMA || !Array.isArray(linksDoc.links)) return null;
  const links = linksDoc.links.filter((link) => link?.vendor_stem === stem && text(link.org_key));
  if (!links.length) return null;
  const filings = [];
  const seen = [];
  for (const link of links) await appendOrgFilings(readFile, filings, seen, link);
  return lobbyingFromFilings(filings, links);
}

function emptyFundingYear(year) {
  return { fiscal_year: year, awards: [], cents: null };
}

function fundingAward(row) {
  return {
    fiscal_year: row.fiscal_year,
    sponsor: text(row.council_member) || null,
    amount: typeof row.amount === "number" && Number.isFinite(row.amount) ? row.amount : null,
    agency: text(row.agency_name) || text(row.agency) || null,
    program: text(row.program_name) || null,
  };
}

function addFundingAward(bucket, row) {
  const award = fundingAward(row);
  bucket.awards.push(award);
  if (award.amount != null) bucket.cents = (bucket.cents ?? 0) + Math.round(award.amount * 100);
}

function rememberOlderYear(state, year, awardCount) {
  const token = `|${year}|`;
  if (!state.olderYears.includes(token)) state.olderYears += token;
  state.olderAwardCount += awardCount;
}

function oldestFundingSlot(state) {
  let which = "a";
  let year = state.a.fiscal_year;
  if (state.b && state.b.fiscal_year < year) {
    which = "b";
    year = state.b.fiscal_year;
  }
  if (state.c && state.c.fiscal_year < year) {
    which = "c";
  }
  return which;
}

function considerFundingRow(state, row) {
  const year = row.fiscal_year;
  if (state.a?.fiscal_year === year) return addFundingAward(state.a, row);
  if (state.b?.fiscal_year === year) return addFundingAward(state.b, row);
  if (state.c?.fiscal_year === year) return addFundingAward(state.c, row);
  if (!state.a) {
    state.a = emptyFundingYear(year);
    return addFundingAward(state.a, row);
  }
  if (!state.b) {
    state.b = emptyFundingYear(year);
    return addFundingAward(state.b, row);
  }
  if (!state.c) {
    state.c = emptyFundingYear(year);
    return addFundingAward(state.c, row);
  }
  const which = oldestFundingSlot(state);
  const oldest = state[which];
  if (year < oldest.fiscal_year) return rememberOlderYear(state, year, 1);
  rememberOlderYear(state, oldest.fiscal_year, oldest.awards.length);
  state[which] = emptyFundingYear(year);
  return addFundingAward(state[which], row);
}

function finishFundingYear(bucket) {
  return {
    fiscal_year: bucket.fiscal_year,
    total: bucket.cents == null ? null : dollars(bucket.cents),
    awards: bucket.awards,
  };
}

function councilFundingForRows(rows) {
  const state = { a: null, b: null, c: null, olderAwardCount: 0, olderYears: "" };
  for (const row of rows) considerFundingRow(state, row);
  const shown = [state.a, state.b, state.c].filter(Boolean).sort((left, right) => right.fiscal_year - left.fiscal_year);
  if (!shown.length) return null;
  return {
    source_url: COUNCIL_FUNDING_SOURCE_URL,
    older_award_count: state.olderAwardCount,
    older_year_count: state.olderYears.split("|").filter(Boolean).length,
    years: shown.map(finishFundingYear),
  };
}

async function councilFundingForVendor(readFile, stem) {
  const rows = await readFile(councilFundingShardPath(stem)).catch(() => null);
  if (!Array.isArray(rows)) return null;
  const mine = rows.filter((row) => row?.org_key === stem && Number.isInteger(row.fiscal_year));
  return mine.length ? councilFundingForRows(mine) : null;
}

function relationshipFacts(release, stem) {
  const row = lookupRelationship(release, stem);
  if (!row) return null;
  return {
    state_lobbying: row.state_lobbying,
    fundraising: row.fundraising,
    corporate_age: row.corporate,
    shared_process_address: row.shared_process_cluster_size >= 2 ? {
      address: row.shared_process_address,
      cluster_size: row.shared_process_cluster_size,
      source_url: row.corporate?.source_url || "https://data.ny.gov/d/n9v6-gdp6",
    } : null,
  };
}

export async function readVendorPublicRecords(readFile, stem) {
  const [lobbying, councilFunding, release] = await Promise.all([
    lobbyingForVendor(readFile, stem),
    councilFundingForVendor(readFile, stem),
    readFile(VENDOR_RELATIONSHIP_RELEASE_PATH).catch(() => null),
  ]);
  const related = relationshipFacts(release, stem);
  if (!lobbying && !councilFunding && !related) return null;
  return {
    lobbying,
    council_funding: councilFunding,
    ...(related || {}),
  };
}

async function attachVendorPublicRecords(body, stem, env) {
  if (typeof env?.ASSETS?.fetch !== "function") return;
  const readFile = async (path) => {
    const response = await env.ASSETS.fetch(new Request(`https://cityscroll.org/${path}`, {
      headers: { Accept: "application/json" },
    }));
    if (!response?.ok) throw new Error(`public record ${response?.status || "missing"}`);
    return response.json();
  };
  const records = await readVendorPublicRecords(readFile, stem).catch(() => null);
  if (!records) return;
  const evidence = body.vendor_evidence && typeof body.vendor_evidence === "object" ? body.vendor_evidence : {};
  body.vendor_evidence = {
    schema: evidence.schema || "cityscroll.vendor_evidence.v1",
    stem,
    ...evidence,
    lobbying: records.lobbying,
    council_funding: records.council_funding,
    state_lobbying: records.state_lobbying || null,
    fundraising: records.fundraising || null,
    corporate_age: records.corporate_age || null,
    shared_process_address: records.shared_process_address || null,
  };
}

async function readVendorRegisteredFallback(origin, stem) {
  const url = new URL(`${origin}/analysis`);
  url.searchParams.set("group_by", "vendor");
  url.searchParams.set("measure", "current");
  url.searchParams.set("limit", "100");
  url.searchParams.set("sample_limit", "10");
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (body?.capability_reference !== "contracts.analysis@1" || !Array.isArray(body.groups)) return null;
    const matchKey = vendorStemMatchKey(stem);
    const match = body.groups.find((group) => vendorStemMatchKey(clean(group?.label, 200)) === matchKey);
    if (!match) return null;
    return {
      ...match,
      as_of: body.freshness?.as_of || body.freshness?.generated_at || "",
    };
  } catch {
    return null;
  }
}

export async function readVendorContracts(env, stem) {
  const origin = String(env?.CONTRACTS_READ_MODEL || CONTRACTS_READ_MODEL).replace(/\/$/, "");
  const url = new URL(origin);
  url.searchParams.set("vendor", vendorContractsFilter(stem));
  url.searchParams.set("limit", String(VENDOR_DOCUMENT_READ_LIMIT));
  url.searchParams.set("vendor_document", "1");
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (body?.capability_reference !== "contracts.browse@1") return null;
    await attachVendorPublicRecords(body, stem, env);
    const matchKey = vendorStemMatchKey(stem);
    const hasDetailMatch = Array.isArray(body.results)
      && body.results.some((result) => vendorStemMatchKey(clean(result?.fields?.vendor_name, 200)) === matchKey);
    if (!hasDetailMatch && !Object.hasOwn(body, "registered_fallback")) {
      const registeredFallback = await readVendorRegisteredFallback(origin, stem);
      if (registeredFallback) return { ...body, registered_fallback: registeredFallback };
    }
    return body;
  } catch {
    return null;
  }
}
