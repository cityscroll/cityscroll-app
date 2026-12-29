// What the City paid a company, for the top of its vendor page: one sentence for
// the latest finished fiscal year, a table by agency, every year held, and
// payees with a similar name, each with its own total. The figures come from the
// published payment totals the Contracts read carries, already added up; this
// module only words them. Money paid is never shown beside contract value
// without saying which is which.

import { resolveAgencyIdentity } from "./agency_identity.mjs";
import { constellationLink } from "./affordance_grammar.mjs";
import { renderNodeSection } from "./civic_document_chrome.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { humanDateText } from "./human_date.mjs";
import { vendorStem } from "./vendor_stem.mjs";

const LEADING_AGENCIES = 5;
const CHECKBOOK_HOME = "https://www.checkbooknyc.com/";
const CHECKBOOK_SEARCH = "https://www.checkbooknyc.com/smart_search/citywide";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const count = (value) => Number(value).toLocaleString("en-US");
const plural = (value, one, many = `${one}s`) => `${count(value)} ${value === 1 ? one : many}`;

/** Whole dollars, which is how the page states a payment total. */
export function paidMoney(amount) {
  const whole = Math.round(Number(amount));
  return `${whole < 0 ? "-" : ""}$${Math.abs(whole).toLocaleString("en-US")}`;
}

/** The payment totals a Contracts read carries, or null when none are held under the name. */
export function vendorPaymentsOf(browse) {
  const payments = browse?.vendor_payments;
  if (payments?.measure !== "money_paid" || !Array.isArray(payments.by_year)) return null;
  return leadYear(payments) ? payments : null;
}

function leadYear(payments) {
  return payments.by_year.find((year) => year.fiscal_year === payments.lead_year?.fiscal_year) || null;
}

function paidSentence(payments) {
  const year = leadYear(payments);
  const paid = `${paidMoney(year.amount_usd)}${year.complete ? "" : " so far"} in fiscal year ${year.fiscal_year}`;
  return {
    lead: Number(year.amount_usd) < 0
      ? `After refunds, the City's payments to this company came to ${paid}`
      : `The City paid this company ${paid}`,
    rest: `, in ${plural(year.payments, "payment")} from ${plural(year.agency_count, "agency or account", "agencies and accounts")}.`,
  };
}

export function vendorPaidText(payments) {
  const { lead, rest } = paidSentence(payments);
  return lead + rest;
}

export function renderVendorPaidLede(payments) {
  const { lead, rest } = paidSentence(payments);
  return `<p class="node-lede"><strong>${esc(lead)}</strong>${esc(rest)}</p>`;
}

function agencyCell(agency) {
  const name = resolveAgencyIdentity(agency).canonical_name || agency;
  const ref = entityRouteRef("agency", name);
  const href = ref ? entityHref({ ref, label: name }) : "";
  return href ? constellationLink({ href, label: name, escape: esc }) : esc(name);
}

function figuresRow(label, figures) {
  return `<tr><th scope="row">${label}</th><td>${esc(paidMoney(figures.amount_usd))}</td><td>${esc(count(figures.payments))}</td></tr>`;
}

function table(label, heading, amountHeading, rows) {
  return `<table class="vendor-paid-table" aria-label="${esc(label)}"><thead><tr><th scope="col">${esc(heading)}</th><th scope="col">${esc(amountHeading)}</th><th scope="col">Payments</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function sum(rows) {
  const cents = rows.reduce((total, row) => total + Math.round(Number(row.amount_usd) * 100), 0);
  return { amount_usd: cents / 100, payments: rows.reduce((total, row) => total + row.payments, 0) };
}

function yearLabel(year) {
  return `Fiscal ${year.fiscal_year}${year.complete ? "" : " so far"}`;
}

function agencyTables(year) {
  const row = (agency) => figuresRow(agencyCell(agency.agency), agency);
  const beyond = year.other_agencies ? [{ ...year.other_agencies, agency: "" }] : [];
  // One agency past the leading ones is shown itself rather than as "1 other".
  const cut = year.agency_count > LEADING_AGENCIES + 1 ? LEADING_AGENCIES : year.by_agency.length;
  const rest = year.by_agency.slice(cut);
  const others = [...rest, ...beyond];
  const othersCount = year.agency_count - Math.min(cut, year.by_agency.length);
  const rows = year.by_agency.slice(0, cut).map(row);
  if (others.length) rows.push(figuresRow(`${esc(count(othersCount))} others`, sum(others)));
  const lead = table("What the City paid, by agency", "Paid by", yearLabel(year), rows);
  if (!rest.length) return lead;
  const named = rest.map(row);
  if (beyond.length) named.push(figuresRow(`${esc(count(year.other_agencies.agency_count))} smaller payers`, year.other_agencies));
  return `${lead}<details class="vendor-paid-more"><summary>Show the ${esc(count(othersCount))} others</summary>${table("The other agencies and accounts", "Paid by", yearLabel(year), named)}</details>`;
}

function relatedPayees(payments, year) {
  if (!payments.related_payees?.length) return "";
  const paidInYear = payments.related_payees
    .map((payee) => ({ payee, figures: payee.by_year.find((held) => held.fiscal_year === year.fiscal_year) }))
    .sort((left, right) => Number(right.figures?.amount_usd ?? -Infinity) - Number(left.figures?.amount_usd ?? -Infinity) || 0);
  const rows = paidInYear.map(({ payee, figures }) => {
    const stem = vendorStem(payee.name);
    const name = stem.length >= 3
      ? constellationLink({ href: `/vendors/${encodeURIComponent(stem)}/`, label: payee.name, escape: esc })
      : esc(payee.name);
    const kind = payee.kind === "joint_venture" ? ` <span class="vendor-paid-kind">Joint venture</span>` : "";
    return figures
      ? figuresRow(`${name}${kind}`, figures)
      : `<tr><th scope="row">${name}${kind}</th><td colspan="2">Not paid in fiscal ${esc(year.fiscal_year)}</td></tr>`;
  });
  return `<h3 id="vendor-related-payees">Paid under similar names</h3>${table("Payees with a similar name", "Payee", yearLabel(year), rows)}<p>Each is a separate payee and is not counted in the total above. A shared name does not prove shared ownership.</p>`;
}

/** Finished years in one table. The year still running is set apart, because part of a year is not comparable to a whole one. */
function yearList(payments) {
  const finished = payments.by_year.filter((held) => held.complete);
  const running = payments.by_year.find((held) => !held.complete);
  if (!finished.length) return "";
  const years = table("What the City paid, by finished fiscal year", "Fiscal year", "Paid", finished.map((held) => figuresRow(esc(yearLabel(held)), held)));
  const soFar = running
    ? `<h3 id="vendor-paid-so-far">Fiscal ${esc(running.fiscal_year)} so far</h3><p>${esc(paidMoney(running.amount_usd))} in ${esc(plural(running.payments, "payment"))}, read ${esc(humanDateText(running.read_at))}. This year ends June 30, ${esc(running.fiscal_year)}.</p>`
    : "";
  return `<h3 id="vendor-paid-years">By fiscal year</h3>${years}<p>The City's fiscal year runs from July 1 to June 30.</p>${soFar}`;
}

export function renderVendorPayments(payments) {
  const year = leadYear(payments);
  const search = `${CHECKBOOK_SEARCH}?${new URLSearchParams({ search_term: payments.name })}`;
  return renderNodeSection({
    heading: "What the City paid",
    headingId: "vendor-paid",
    extraClass: "vendor-paid",
    exportClass: "vendor_payments",
    body: `${agencyTables(year)}<p>Payments to ${esc(payments.name)} as the main contractor. Money it received through another contractor is not included. <a href="${CHECKBOOK_HOME}">Checkbook NYC</a>, read ${esc(humanDateText(year.read_at))}. <a href="${esc(search)}">Search Checkbook NYC for this company</a>.</p>${yearList(payments)}${relatedPayees(payments, year)}`,
  });
}

/** The line that keeps contract value apart from the payments above it. */
export const CONTRACT_VALUE_NOTE = "Contract values are what the City agreed to spend over each contract's whole term. They are not money paid, and they do not add up to the payments above.";
