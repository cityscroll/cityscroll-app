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

import { resolveAgencyIdentity } from "./agency_identity.mjs";
import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import { renderNodeActions, renderNodeSection } from "./civic_document_chrome.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { normalizeProcurementTitle } from "./procurement_title_normalizer.mjs";
import { procurementVendorFollowHref } from "./procurement_document.mjs";
import { vendorFootprintScopeHref } from "./vendor_footprint.mjs";
import { readVendorPublicRecords } from "../worker/src/lib/vendor_document_evidence.mjs";
import { vendorStem, vendorStemMatchKey } from "./vendor_stem.mjs";
import defaultDosVendorLookup from "./data/dos_entities_vendor_lookup.json" with { type: "json" };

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
    contract_id: clean(fields.contract_id, 320) || null,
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
 * Resolve one NY Department of State corporate entity record for a vendor stem.
 * Strict link-not-merge policy: only `one_match` with exactly one record
 * renders; `several_matches` and `candidates_only` remain unlinked (null).
 */
export function resolveVendorCorporateEntity(stem, dosLookup = defaultDosVendorLookup) {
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
  if (payments) {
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
  const fallback = !rows.length ? registeredFallbackGroup(browse.registered_fallback, matchKey) : null;
  if (fallback) {
    const fallbackAgencies = new Map();
    const sampleRows = fallback.contract_sample.map((sample) => {
      const agencyName = sample.agency_name || "";
      const agencyRef = agencyName ? entityRouteRef("agency", agencyName) : "";
      const agencyHref = agencyRef ? entityHref({ ref: agencyRef, label: agencyName }) : "";
      if (agencyName) {
        const entry = fallbackAgencies.get(agencyName) || { name: agencyName, href: agencyHref, count: 0 };
        entry.count += 1;
        fallbackAgencies.set(agencyName, entry);
      }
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
      agencies: [...fallbackAgencies.values()].sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)),
      browse_href: fallback.browse_href,
    });
  }
  // A page past the read limit lists the newest rows and counts only what it
  // lists; the total is the capability's own match count for the filter.
  const truncated = Boolean(browse.pagination?.truncated);
  return projectEvidence({
    ...base,
    state: rows.length ? "available" : browse.registered_fallback_unavailable ? "unavailable" : "empty",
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
  });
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
      escape: esc,
    }),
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
  const count = view.truncated
    ? `Latest ${view.rows.length.toLocaleString("en-US")} of ${view.total_matches.toLocaleString("en-US")} contracts`
    : plural(view.rows.length, "contract");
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
  const lede = view.state === "available" ? `<p class="node-lede">${esc(vendorSubtitle(view))}</p>` : "";
  const match = view.name_match ? `<p class="vendor-name-match">${esc(view.name_match)}</p>` : "";
  return `<header class="node-hero civic-object-hero vendor-hero"><p class="node-kicker civic-object-kicker">Vendor</p><h1>${esc(view.name)}</h1>${match}${lede}${actions}</header>`;
}

export function renderVendorKpis(view) {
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
    body: `<ul class="node-record-list">${rows}</ul>${factLine(agencies)}${factLine(council)}${factLine(subjects)}${factLine(span)}<p>${vendorSource(record, "Reported to the City Clerk")}</p>`,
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
    body: `${groups}${older}<p>${vendorSource(record, "City Council expense funding")}</p>`,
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
    body: `<p>Awards and registrations come from this page’s contract records. Checkbook payments cover the matching payee${years ? ` in ${esc(years)}` : ""}${spending.as_of ? ` as of ${esc(spending.as_of)}` : ""}.</p><ul class="node-record-list">${paidRows}</ul><p>${vendorSource(spending, "Checkbook NYC spending")}</p>`,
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
  return money + sources + renderVendorLobbyingFilings(view) + renderVendorCouncilFunding(view);
}

export function renderVendorContracts(view) {
  const shown = view.rows.slice(0, VENDOR_DOCUMENT_INLINE_LIMIT);
  const more = view.browse_href || view.rows.length > shown.length || view.truncated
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
    body: `<ul class="node-record-list vendor-contract-list">${shown.map(renderContractRow).join("")}</ul>${more}`,
  });
}

const SOURCE_LINE = "City Record award notices, PASSPort Public contracts and Checkbook contracts";

export function renderVendorProvenance(view) {
  const spellings = (view.names || []).length > 1
    ? ` Published spellings: ${view.names.map(esc).join("; ")}.`
    : "";
  const asOf = view.as_of ? ` As of ${esc(view.as_of)}.` : "";
  return `<aside class="vendor-provenance" aria-label="Sources"><p>Contracts are grouped by the vendor name as published.${spellings} Sources: ${SOURCE_LINE}.${asOf}</p></aside>`;
}

export function renderVendorStateBody(view) {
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
