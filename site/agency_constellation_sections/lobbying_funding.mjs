import { renderNodeSection } from "../civic_document_chrome.mjs";
import { agencyCategoryArchiveHref } from "../agency_constellation_model.mjs";
import { humanDateText } from "../human_date.mjs";

const CITY_CLERK_FILINGS = "https://data.cityofnewyork.us/d/fmf3-knd8";
const COUNCIL_EXPENSE_FUNDING = "https://rnd.council.nyc.gov/expense_funding/";

const esc = (value) => String(value ?? "").replace(/[<>&"']/g, (char) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
}[char]));

const countText = (value) => Number(value || 0).toLocaleString("en-US");

const money = (value) => Number.isFinite(Number(value))
  ? new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Number(value))
  : "";

function countLink(href, value) {
  const text = countText(value);
  if (!href) return esc(text);
  return `<a href="${esc(href)}">${esc(text)}</a>`;
}

function lobbyingColumn(lobbying, asOf, awardsHref) {
  if (!lobbying?.organizations_naming_agency) return "";
  const window = lobbying.window || {};
  const years = window.from_year && window.to_year ? `${window.from_year}–${window.to_year}` : "";
  const orgs = lobbying.organizations_naming_agency;
  const withAward = lobbying.of_those_with_award_from_agency || 0;
  const recipients = lobbying.award_recipients || 0;
  const filing = lobbying.award_recipients_filing_lobbying_reports || 0;
  const budget = lobbying.subjects?.budget || 0;
  const procurement = lobbying.subjects?.procurement || 0;
  const subjectLine = budget || procurement
    ? `<p>In those filings, ${countLink(CITY_CLERK_FILINGS, budget)} name budget and ${countLink(CITY_CLERK_FILINGS, procurement)} name procurement.</p>`
    : "";
  const recipientLine = recipients
    ? `<p>Award notices name ${countLink(awardsHref, recipients)} ${recipients === 1 ? "organization" : "organizations"}. ${countLink(CITY_CLERK_FILINGS, filing)} of them ${filing === 1 ? "files" : "file"} lobbying reports. Award notices as of ${esc(humanDateText(asOf?.awards))}.</p>`
    : "";
  return `<div class="agency-lobbying-funding-column">
    <h3>Lobbying filings</h3>
    <p>${years ? `Report years ${esc(years)}. ` : ""}<a href="${CITY_CLERK_FILINGS}">City Clerk lobbying reports</a>. Filings as of ${esc(humanDateText(asOf?.lobbying))}.</p>
    <p>${countLink(CITY_CLERK_FILINGS, orgs)} ${orgs === 1 ? "organization" : "organizations"} reported lobbying this agency.</p>
    <p>${countLink(awardsHref, withAward)} of them ${withAward === 1 ? "holds" : "hold"} an award from this agency.</p>
    ${recipientLine}
    ${subjectLine}
  </div>`;
}

function councilColumn(rows, asOf) {
  if (!rows?.length) return "";
  const body = rows.map((row) => `<tr>
      <td>${esc(row.fiscal_year)}</td>
      <td>${esc(countText(row.awards))}</td>
      <td>${esc(money(row.amount))}</td>
      <td>${esc(countText(row.organizations))}</td>
      <td>${esc(money(row.median_amount))}</td>
    </tr>`).join("");
  const programs = rows.map((row) => {
    const items = (row.top_programs || []).map((program) =>
      `<li>${esc(program.name)} — ${esc(countText(program.awards))} ${program.awards === 1 ? "award" : "awards"}, ${esc(money(program.amount))}</li>`,
    ).join("");
    if (!items) return "";
    return `<h4>Fiscal year ${esc(row.fiscal_year)}</h4><ul>${items}</ul>`;
  }).join("");
  return `<div class="agency-lobbying-funding-column">
    <h3>Council funding</h3>
    <p>City Council expense funding this agency manages. <a href="${COUNCIL_EXPENSE_FUNDING}">City Council expense funding</a>. Funding as of ${esc(humanDateText(asOf?.council_funding))}.</p>
    <table class="agency-council-funding-table">
      <caption>Council funding by fiscal year</caption>
      <thead><tr>
        <th scope="col">Fiscal year</th>
        <th scope="col">Awards</th>
        <th scope="col">Amount</th>
        <th scope="col">Organizations</th>
        <th scope="col">Median award</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
    ${programs ? `<h3>Largest programs</h3>${programs}` : ""}
  </div>`;
}

export function renderAgencyLobbyingFundingSection(entry, { agencyId = "" } = {}) {
  if (!entry || (!entry.lobbying?.organizations_naming_agency && !entry.council_funding?.length)) return "";
  const awardsHref = agencyId ? agencyCategoryArchiveHref(agencyId, "contracts") : "";
  const columns = [
    lobbyingColumn(entry.lobbying, entry.as_of, awardsHref),
    councilColumn(entry.council_funding, entry.as_of),
  ].filter(Boolean).join("");
  if (!columns) return "";
  const browseHref = agencyId
    ? `/browse/lobbying-awards/?agency=${encodeURIComponent(agencyId)}`
    : "/browse/lobbying-awards/";
  return renderNodeSection({
    heading: "Lobbying filings and Council funding",
    headingId: "agency-lobbying-funding-heading",
    exportClass: "object_members",
    extraClass: "node-card civic-object-section agency-lobbying-funding",
    attrs: { id: "agency-lobbying-funding", "data-agency-lobbying-funding": "1" },
    body: `<div class="agency-lobbying-funding-columns">${columns}</div><p class="agency-lobbying-funding-browse"><a href="${esc(browseHref)}">Browse organizations with lobbying filings, awards and Council funding</a></p>`,
  });
}

export const lobbyingFundingSection = Object.freeze({
  id: "lobbying-funding",
  order: 42,
  styleOrder: 42,
  style: `.agency-lobbying-funding-columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr));gap:1.25rem}
.agency-council-funding-table{width:100%;border-collapse:collapse}
.agency-council-funding-table th,.agency-council-funding-table td{text-align:left;padding:.25rem .5rem .25rem 0;vertical-align:top}
.agency-vendor-lobbying-marker{display:inline-block;margin-left:.5rem;font-size:.85em}`,
  render(view) {
    const entry = view.displayView?.lobbying_funding || view.view?.lobbying_funding || null;
    const agencyId = view.displayView?.canonical_id || view.view?.canonical_id || "";
    return renderAgencyLobbyingFundingSection(entry, { agencyId });
  },
});
