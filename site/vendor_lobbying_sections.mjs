// Lobbying filings and City Council expense funding on a vendor page.
// A section is omitted when it has no rows. Copy states what a filing reported
// and what an award record prints. It does not describe meetings or outcomes.

import { officialSourceLink } from "./affordance_grammar.mjs";
import { renderNodeSection } from "./civic_document_chrome.mjs";

function vendorMoney(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const whole = Number.isInteger(value);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(value);
}

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

function sourceLink(record, label) {
  if (!record?.source_url) return "";
  return officialSourceLink({ href: record.source_url, label, className: "node-source-link", escape: esc });
}

function factLine(text) {
  return text ? `<p>${esc(text)}</p>` : "";
}

function countLabel(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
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
    body: `<ul class="node-record-list">${rows}</ul>${factLine(agencies)}${factLine(council)}${factLine(subjects)}${factLine(span)}<p>${sourceLink(record, "Reported to the City Clerk")}</p>`,
  });
}

export function renderVendorCouncilFunding(view) {
  const record = view?.council_funding;
  const years = Array.isArray(record?.years) ? record.years.filter((year) => year.awards?.length) : [];
  if (!years.length) return "";
  const groups = years.map((year) => {
    const total = year.total != null ? ` · ${vendorMoney(year.total)}` : "";
    const awards = year.awards.map((award) => {
      const parts = [`FY${award.fiscal_year}`];
      if (award.sponsor) parts.push(award.sponsor);
      if (award.amount != null) parts.push(vendorMoney(award.amount));
      if (award.agency) parts.push(award.agency);
      if (award.program) parts.push(award.program);
      return `<li class="node-record"><span>${esc(parts.join(" · "))}</span></li>`;
    }).join("");
    return `<h3>FY${esc(year.fiscal_year)}${esc(total)}</h3><ul class="node-record-list">${awards}</ul>`;
  }).join("");
  const older = record.older_year_count > 0
    ? factLine(`${countLabel(record.older_award_count)} awards in ${countLabel(record.older_year_count)} earlier fiscal years`)
    : "";
  return renderNodeSection({
    heading: "City Council funding",
    headingId: "vendor-council-funding",
    extraClass: "vendor-council-funding",
    exportClass: "vendor_council_funding",
    attrs: { "data-vendor-council-funding": "1" },
    body: `${groups}${older}<p>${sourceLink(record, "City Council expense funding")}</p>`,
  });
}
