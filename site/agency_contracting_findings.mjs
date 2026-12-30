/**
 * Contracting findings on an agency page.
 *
 * The published oversight read model already carries one row per printed
 * agency name for four findings. This module resolves those names onto an
 * agency page and prints each name on its own line. It does not add rows
 * together and it does not recompute a share.
 *
 * The block is small: at most five printed names per finding, and a count
 * plus a link when more names resolve to one page. That fits the agency
 * document, so the section is written there and stays out of the deferred
 * relationship fragment.
 */

import { reconcileAgencyIdentity } from "./agency_identity.mjs";

// The four findings that publish agency rows, and the public page of each.
// The addresses match the oversight pages and do not change once published.
const AGENCY_FINDINGS = Object.freeze([
  ["city_record_notice_timing", "short-deadlines"],
  ["registration_retroactivity", "retroactive-registration"],
  ["award_method_drift", "awards-without-competition"],
  ["market_concentration", "concentrated-markets"],
]);

export const AGENCY_CONTRACTING_FINDINGS_SCHEMA = "cityscroll.agency_contracting_findings.v1";
export const AGENCY_CONTRACTING_FINDINGS_METHOD = "agency_contracting_findings_printed_name_v1";
export const PRINTED_NAME_LINE_LIMIT = 5;

const COUNT_LABELS = Object.freeze({
  notices: "Notices",
  with_due_date: "With a due date",
  expired_or_same_day: "Due on or before start",
  short_window: "Due in 1–7 days",
  special_case_or_noncompetitive: "Special case or non-competitive",
  dated_registrations: "Dated registrations",
  over_30_days_late: "Over 30 days after start",
  over_90_days_late: "Over 90 days after start",
  over_365_days_late: "Over 365 days after start",
  registered_after_end: "Registered after end",
  june_registrations: "June registrations",
  contracts: "Contracts",
  noncompetitive_contracts: "Non-competitive contracts",
  contracts_since_baseline: "Contracts after 2015",
  dollars_since_baseline: "Contract value after 2015",
  five_year_runs: "Runs of five or more years",
});

const SHARE_LABELS = Object.freeze({
  short_or_expired_share: "Short or expired share",
  special_case_share: "Special case or non-competitive share",
  june_share: "June share",
  first_time_vendor_dollar_share: "Share to first-time vendors",
  returning_vendor_rate: "Share of vendors that returned",
});

const SHARE_DENOMINATORS = Object.freeze({
  short_or_expired_share: "notices with a due date",
  special_case_share: "all notices",
  june_share: "dated registrations",
  first_time_vendor_dollar_share: "contract dollars",
  returning_vendor_rate: "vendor-name years with a contract",
});

const TREND_WORDS = Object.freeze({
  rising: "rising",
  sustained: "sustained",
  rising_and_sustained: "rising and sustained",
  neither: "neither",
});

const esc = (value) => String(value ?? "").replace(/[<>&"']/g, (char) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
}[char]));

function whole(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? "");
  const digits = String(Math.round(Math.abs(number)));
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return number < 0 ? `-${grouped}` : grouped;
}

function percent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? "");
  return `${(number * 100).toFixed(1)}%`;
}

function dollars(value) {
  const text = String(value);
  const [head, fraction = ""] = text.split(".");
  const grouped = head.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${fraction ? `${grouped}.${fraction}` : grouped}`;
}

function shareText(column, value) {
  if (value == null) return "too few to give a share";
  return `${percent(value)} of ${SHARE_DENOMINATORS[column]}`;
}

function lineFromRow(table, row) {
  const agencyIndex = table.columns.indexOf("agency");
  const counts = [];
  const shares = [];
  let judgement = null;
  table.columns.forEach((column, index) => {
    if (column === "agency" || column === "small_base" || column === "trend_not_judged") return;
    const value = row[index];
    if (column === "trend") {
      judgement = value == null ? "too few awards to judge" : (TREND_WORDS[value] || String(value).replaceAll("_", " "));
      return;
    }
    if (Object.hasOwn(SHARE_LABELS, column)) {
      shares.push({ label: SHARE_LABELS[column], text: shareText(column, value) });
      return;
    }
    if (column === "dollars_since_baseline") {
      counts.push({ label: COUNT_LABELS[column] || column, text: dollars(value) });
      return;
    }
    if (Object.hasOwn(COUNT_LABELS, column)) {
      counts.push({ label: COUNT_LABELS[column], text: whole(value) });
    }
  });
  return {
    printed_name: row[agencyIndex],
    counts,
    shares,
    judgement,
  };
}

/**
 * Rows of the four findings whose printed name resolves to this agency.
 * Absent when none do, so the page can omit the section.
 */
export function projectAgencyContractingFindings(canonicalId, document, publisherRows = []) {
  const id = String(canonicalId || "").trim();
  if (!id || !document?.indicators) return null;
  const findings = [];
  for (const [indicatorId, slug] of AGENCY_FINDINGS) {
    const entry = document.indicators[indicatorId];
    const table = entry?.agency_rows;
    if (!table?.rows || !entry?.overview?.title) continue;
    const agencyIndex = table.columns.indexOf("agency");
    const matched = table.rows.filter((row) => {
      const identity = reconcileAgencyIdentity(row[agencyIndex], publisherRows);
      return identity?.canonical_id === id;
    });
    if (!matched.length) continue;
    const href = `/oversight/${slug}/`;
    const overflow = matched.length > PRINTED_NAME_LINE_LIMIT;
    findings.push({
      id: indicatorId,
      title: entry.overview.title,
      href,
      source_vocabulary: table.source_vocabulary,
      printed_name_count: matched.length,
      table_href: `${href}#every-agency`,
      lines: overflow ? [] : matched.map((row) => lineFromRow(table, row)),
    });
  }
  if (!findings.length) return null;
  return {
    schema: AGENCY_CONTRACTING_FINDINGS_SCHEMA,
    method: AGENCY_CONTRACTING_FINDINGS_METHOD,
    findings,
  };
}

function renderLine(line) {
  const counts = line.counts.map((item) => `<li>${esc(item.label)}: ${esc(item.text)}</li>`).join("");
  const shares = line.shares.map((item) => `<li>${esc(item.label)}: ${esc(item.text)}</li>`).join("");
  const judgement = line.judgement == null ? "" : `<li>Judgement: ${esc(line.judgement)}</li>`;
  return `<li class="agency-contracting-name"><p>${esc(line.printed_name)}</p><ul>${counts}${shares}${judgement}</ul></li>`;
}

function renderFinding(finding) {
  const body = finding.lines.length
    ? `<ul class="agency-contracting-names">${finding.lines.map(renderLine).join("")}</ul>`
    : `<p>${esc(String(finding.printed_name_count))} printed names resolve to this agency. <a href="${esc(finding.table_href)}">Full table</a></p>`;
  return `<section class="agency-contracting-finding">
<h3><a href="${esc(finding.href)}">${esc(finding.title)}</a></h3>
<p>Names come from ${esc(finding.source_vocabulary)}.</p>
${body}
</section>`;
}

export function renderAgencyContractingFindings(reading) {
  if (!reading?.findings?.length) return "";
  const findings = reading.findings.map(renderFinding).join("");
  return `<section class="node-section agency-contracting-findings" id="agency-contracting-findings" aria-labelledby="agency-contracting-findings-heading"><h2 id="agency-contracting-findings-heading">Contracting findings</h2>${findings}<p>A figure here is a count from public records and does not show that a rule was broken.</p></section>`;
}
