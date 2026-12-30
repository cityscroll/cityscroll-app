// A company's contract record with the City, shown on its vendor page after
// what the City paid. The figures come from the published vendor contract
// record. A registered amount is a ceiling, not money paid, and strata are
// not added together. When no record is held, this section is left out.

import { contractGroupLabel, plainLimitLine } from "../capabilities/vendor_contract_record.mjs";
import { renderNodeSection } from "./civic_document_chrome.mjs";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const count = (value) => Number(value).toLocaleString("en-US");
const plural = (value, one, many = `${one}s`) => `${count(value)} ${value === 1 ? one : many}`;

export function registeredMoney(amount) {
  const whole = Math.round(Number(amount));
  return `${whole < 0 ? "-" : ""}$${Math.abs(whole).toLocaleString("en-US")}`;
}

/** The contract record a Contracts read carries, or null when none is held. */
export function vendorContractRecordOf(browse) {
  const record = browse?.vendor_contract_record;
  if (record?.measure !== "registered_contract_amount" || !Array.isArray(record.by_stratum)) return null;
  return record;
}

function yearSpan(record) {
  if (record.first_fiscal_year == null) return "";
  return record.first_fiscal_year === record.last_fiscal_year
    ? `fiscal year ${record.first_fiscal_year}`
    : `fiscal years ${record.first_fiscal_year} through ${record.last_fiscal_year}`;
}

export function vendorContractRecordText(record) {
  const years = yearSpan(record);
  const agencies = record.bounds?.by_agency?.total ?? record.by_agency.length;
  return `${plural(record.contracts, "registered contract")} with ${plural(agencies, "agency", "agencies")}${years ? `, ${years}` : ""}.`;
}

function stratumTable(record) {
  const rows = record.by_stratum.map((row) => `<tr><th scope="row">${esc(contractGroupLabel(row.stratum))}</th><td>${esc(row.document_code)}</td><td>${esc(count(row.contracts))}</td><td>${esc(registeredMoney(row.current_usd))}</td></tr>`);
  const cut = record.bounds?.by_stratum?.cut
    ? `<p>The list of contract groups is cut: ${esc(count(record.bounds.by_stratum.returned))} of ${esc(count(record.bounds.by_stratum.total))} shown.</p>`
    : "";
  return `<div class="vendor-contract-record-scroll" role="region" tabindex="0" aria-label="Registered contracts by contract group and document code"><table class="vendor-paid-table vendor-contract-record-table"><thead><tr><th scope="col">Contract group</th><th scope="col">Document code</th><th scope="col">Contracts</th><th scope="col">Current registered amount</th></tr></thead><tbody>${rows.join("")}</tbody></table></div><p>These lines sit side by side. They are not added into one total. A registered amount is a ceiling, not money the City paid.</p>${cut}`;
}

function agencyTable(record) {
  const rows = record.by_agency.map((row) => `<tr><th scope="row">${esc(row.agency)}</th><td>${esc(count(row.contracts))}</td><td>${esc(count(row.standard_contracts))}</td><td>${esc(registeredMoney(row.standard_usd))}</td><td>${esc(registeredMoney(row.standard_child_order_usd))}</td></tr>`);
  const cut = record.bounds?.by_agency?.cut
    ? `<p>The agency list is cut: ${esc(count(record.bounds.by_agency.returned))} of ${esc(count(record.bounds.by_agency.total))} shown in the full answer.</p>`
    : "";
  return `<h3 id="vendor-contract-agencies">By agency</h3><div class="vendor-contract-record-scroll" role="region" tabindex="0" aria-label="Registered contracts by agency"><table class="vendor-paid-table vendor-contract-record-table"><thead><tr><th scope="col">Agency</th><th scope="col">Contracts</th><th scope="col">Standard prime contracts</th><th scope="col">Their registered amount</th><th scope="col">Of that, orders under a master agreement</th></tr></thead><tbody>${rows.join("")}</tbody></table></div><p>The first count includes every contract group. The dollar columns cover standard prime contracts only, and the last column is the part of that amount on orders under a master agreement.</p>${cut}`;
}

function timingLine(record) {
  const timing = record.registration_timing;
  if (!timing) return "";
  const pool = timing.pool_contracts_not_read
    ? ` ${esc(plural(timing.pool_contracts_not_read, "master agreement"))} ${timing.pool_contracts_not_read === 1 ? "is" : "are"} set aside from these counts.`
    : "";
  return `<p>Of ${esc(plural(timing.contracts, "contract"))} read for registration timing, ${esc(count(timing.over_30_days))} were registered more than 30 days after the start date, ${esc(count(timing.over_90_days))} more than 90 days, and ${esc(count(timing.over_365_days))} more than 365 days. ${esc(plural(timing.after_end_date, "contract"))} ${timing.after_end_date === 1 ? "was" : "were"} registered after the end date.${pool} A late registration does not show whose delay it was.</p>`;
}

function subcontractorLine(record) {
  const sub = record.as_subcontractor;
  if (!sub) return "";
  const years = sub.first_fiscal_year == null ? "" : `, ${esc(yearSpan({ first_fiscal_year: sub.first_fiscal_year, last_fiscal_year: sub.last_fiscal_year }))}`;
  return `<p>Also named as a subcontractor on ${esc(plural(sub.rows, "row"))} under ${esc(plural(sub.prime_contracts, "prime contract"))} and ${esc(plural(sub.prime_vendors, "prime vendor"))}${years}. The registered subcontract amounts come to ${esc(registeredMoney(sub.current_usd))}. That figure counts every status the publisher prints, rejected and canceled rows included, and it is not money on top of the prime contract.</p>`;
}

const SEPARATE_LIST = "<p>The contracts and awards listed below are a separate list, drawn from City Record award notices, PASSPort Public and Checkbook NYC. Its count differs from this record, which counts every registered expense contract since fiscal year 2010.</p>";

function limits(record) {
  return (record.does_not_show || []).map((line) => `<li>${esc(plainLimitLine(line))}</li>`).join("");
}

export function renderVendorContractRecord(record, { contractsListFollows = false } = {}) {
  const href = `/vendor-contract-record?company=${encodeURIComponent(record.name)}`;
  const years = yearSpan(record);
  const agencies = record.bounds?.by_agency?.total ?? record.by_agency.length;
  const lede = record.contracts
    ? `This company is the prime vendor on ${plural(record.contracts, "registered contract")} with ${plural(agencies, "agency", "agencies")}${years ? `, ${years}` : ""}.`
    : "This company has no prime contract in the record.";
  return renderNodeSection({
    heading: "Contract record",
    headingId: "vendor-contract-record",
    extraClass: "vendor-contract-record",
    exportClass: "vendor_contract_record",
    body: `<p class="node-lede">${esc(lede)} A registered amount is a ceiling, not money the City paid. A spelling is not an identity.</p>${stratumTable(record)}${agencyTable(record)}${timingLine(record)}${subcontractorLine(record)}${contractsListFollows ? SEPARATE_LIST : ""}<p><a href="${esc(href)}">Full contract record</a></p><h3 id="vendor-contract-record-limits">What this record does not show</h3><ul>${limits(record)}</ul>`,
  });
}
