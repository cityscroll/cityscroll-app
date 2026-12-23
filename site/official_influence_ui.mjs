/**
 * Browser-safe official influence panels (no entity_resolution imports).
 *
 * Build/measure logic lives in official_influence.mjs (Node/host only).
 * The SPA imports this module so public Pages artifacts never resolve
 * outside the site/ document root.
 */

import { officialProfileSectionHref } from "./official_profile_navigation.mjs";
import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";

const clean = (value, max = 400) =>
  String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const LOBBY_VISIBLE_ROWS = 25;
const SUBJECT_LABELS = new Map([
  ["budget", "Budget"],
  ["procurement", "Procurement"],
  ["local_legislation", "Local legislation"],
  ["real_property", "Real property"],
  ["board_or_commission", "Board or commission"],
  ["rule", "Rule"],
  ["resolution", "Resolution"],
  ["state_issue", "State issue"],
  ["oversight_hearing", "City Council oversight hearing"],
]);
const countText = (number) => number.toLocaleString("en-US");
const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

/** Compact district/term line for official profiles. */
export function renderPersonHubFactsHTML(hubBag, { escapeHtml } = {}) {
  if (!hubBag?.person_id) return "";
  const esc = typeof escapeHtml === "function" ? escapeHtml : (v) => String(v ?? "");
  const parts = [];
  if (hubBag.district) parts.push(`District ${esc(hubBag.district)}`);
  const term = hubBag.current_term;
  if (term?.term_start) {
    const end = term.term_end ? `–${esc(term.term_end)}` : "";
    parts.push(`Term ${esc(term.term_start)}${end}`);
  }
  if (!parts.length) return "";
  return `<p class="official-hub-facts" data-person-hub="linked" lang="en" dir="ltr">${parts.join(" · ")}</p>`;
}

/**
 * In-page walk chrome: lobby / campaign finance / published roll-call votes.
 * Only links sections that actually render — never invents missing evidence.
 * Labels stay module-local (same register as lobby/CFB section titles) so the
 * home.cold i18n payload does not grow.
 *
 * @param {{ hasLobby?: boolean, hasCfb?: boolean, hasVotes?: boolean }} opts
 */
export function renderOfficialWalkHTML(opts = {}) {
  const parts = [];
  if (opts.hasLobby) parts.push(["official-lobby", "Lobbying clients"]);
  if (opts.hasCfb) parts.push(["official-cfb", "Campaign finance"]);
  // Votes live on the existing official panel root (no eager entities id stamp).
  if (opts.hasVotes) parts.push(["official-skim", "Published roll-call votes"]);
  if (parts.length < 2) return "";
  const links = parts
    .map(([sectionId, label], i) => {
      const href = officialProfileSectionHref(opts.officialId, sectionId) || `#${sectionId}`;
      return (
      `${i ? '<span class="official-walk-sep" aria-hidden="true"> → </span>' : ""}`
      + `<a class="official-walk-link" href="${href}" data-official-section-link="${sectionId}">${label}</a>`
      );
    })
    .join("");
  return `<nav class="official-walk" data-official-walk="1" aria-label="On this page">`
    + `<div class="chain-h" id="official-walk-heading">On this page</div>`
    + `<p class="official-walk-line">${links}</p></nav>`;
}

/**
 * Walk strip + lobby + CFB panels (test/helper path; product path is
 * renderLobbyInfluenceHTML → renderCfbInfluenceHTML staging).
 */
export function renderOfficialInfluenceChrome({
  lobbyBag = null,
  cfbBag = null,
  hasVotes = false,
  officialId = null,
  escapeHtml,
  translate,
} = {}) {
  const lobby = lobbySectionHTML(lobbyBag, { escapeHtml, translate });
  const hasCfb = Array.isArray(cfbBag?.donors) && cfbBag.donors.length > 0
    || Number(cfbBag?.contribution_count) > 0;
  return (
    renderOfficialWalkHTML({ hasLobby: Boolean(lobby), hasCfb, hasVotes, officialId })
    + lobby
    + cfbSectionHTML(cfbBag, { escapeHtml })
  );
}

// A cached earlier lookup contains a capped set of client–firm–year edges.
// Keep the named organizations and years readable without treating edges as reports.
function earlierLobbyOrganizations(edges) {
  const organizations = new Map();
  for (const { from_org_key, from_org_display, report_year } of edges) {
    const key = from_org_key || from_org_display;
    if (!key) continue;
    if (!organizations.has(key)) organizations.set(key, {
      display_name: from_org_display || from_org_key, report_years: [],
    });
    const { report_years } = organizations.get(key);
    if (report_year && !report_years.includes(report_year)) report_years.push(report_year);
  }
  return [...organizations.values()];
}

function fundingCellHTML(funding, esc) {
  if (!funding?.length) return "—";
  return funding.map(({ fiscal_year, awards, awards_with_amount, dollars }) => {
    const awardText = `${countText(awards)} ${awards === 1 ? "award" : "awards"}`;
    const amount = Number.isFinite(dollars) ? dollars.toLocaleString("en-US", {
      style: "currency", currency: "USD", minimumFractionDigits: Number.isInteger(dollars) ? 0 : 2,
    }) : "";
    const label = awards_with_amount < awards ? " disclosed" : "";
    return `<div>FY ${esc(fiscal_year)} · ${awardText}${amount ? ` · ${amount}${label}` : ""}</div>`;
  }).join("");
}

function lobbyRowHTML(row, index, esc) {
  const name = row.display_name || "Unnamed organization";
  const organization = row.vendor_stem
    ? constellationLink({ href: `/vendors/${encodeURIComponent(row.vendor_stem)}/`, label: name, escape: esc })
    : esc(name);
  const subjects = (row.subjects || []).map((key) => SUBJECT_LABELS.get(key)).filter(Boolean);
  return `<tr${row.sponsored_funding?.length ? " data-sponsored-funding" : ""}${index >= LOBBY_VISIBLE_ROWS ? " hidden" : ""}>
    <th scope="row">${organization}</th>
    <td>${row.report_count == null ? "—" : countText(row.report_count)}</td>
    <td>${esc(row.report_years.join(", ")) || "—"}</td>
    <td>${esc(subjects.join(", ")) || "—"}</td>
    <td>${fundingCellHTML(row.sponsored_funding, esc)}</td>
  </tr>`;
}

function lobbyRowStatus(shown, total) {
  return `Showing ${countText(shown)} of ${countText(total)} listed ${total === 1 ? "organization" : "organizations"}.`;
}

/** Lobby body only (no walk). */
function lobbySectionHTML(bag, { escapeHtml: esc = escapeText } = {}) {
  const current = Array.isArray(bag?.organizations);
  const rows = current ? bag.organizations : earlierLobbyOrganizations(bag?.edges || []);
  if (!rows.length) return "";
  const { first, last } = bag.report_year_range || {};
  const window = first && last ? (first === last ? first : `${first}–${last}`) : "";
  const organizationCount = bag.organization_count;
  const reportCount = bag.report_count;
  const lead = current
    ? `${countText(organizationCount)} ${organizationCount === 1 ? "organization" : "organizations"} reported lobbying this official in ${countText(reportCount)} ${reportCount === 1 ? "report" : "reports"}${window ? ` (${esc(window)})` : ""}.`
    : "Organizations in an earlier City Clerk filing sample.";
  const funded = rows.some((row) => row.sponsored_funding?.length);
  const sources = [officialSourceLink({
    href: "https://data.cityofnewyork.us/d/fmf3-knd8", label: "City Clerk lobbying reports",
    newTabLabel: "(opens in new tab)", escape: esc,
  })];
  if (funded) sources.push(officialSourceLink({
    href: "https://rnd.council.nyc.gov/expense_funding/", label: "City Council expense funding",
    newTabLabel: "(opens in new tab)", escape: esc,
  }));
  const items = rows.map((row, index) => lobbyRowHTML(row, index, esc)).join("");
  const expandable = rows.length > LOBBY_VISIBLE_ROWS;
  return `<section class="official-lobby-influence" id="official-lobby" data-lobby-status="linked" aria-labelledby="official-lobby-heading" lang="en" dir="ltr">
    <h3 class="chain-h" id="official-lobby-heading">Lobbying clients</h3>
    <p>${lead} ${sources.join(" · ")}</p>
    ${organizationCount > rows.length ? `<p>The table lists the ${countText(rows.length)} organizations with the most reports.</p>` : ""}
    ${funded || expandable ? `<div style="display:flex;flex-wrap:wrap;align-items:center;gap:12px">
      ${funded ? '<label><input type="checkbox" data-lobby-funding-filter> Sponsored funding</label>' : ""}
      ${expandable ? `<button type="button" class="act" data-lobby-show-all aria-controls="official-lobby-table" aria-expanded="false">Show all ${countText(rows.length)}</button>` : ""}
    </div>
    <p data-lobby-row-status role="status">${lobbyRowStatus(Math.min(rows.length, LOBBY_VISIBLE_ROWS), rows.length)}</p>` : ""}
    <div role="region" aria-label="Lobbying reports table" tabindex="0" style="overflow-x:auto">
      <table class="official-vote-table" id="official-lobby-table" style="min-width:32rem;overflow-wrap:anywhere">
        <thead><tr>
          <th scope="col">Organization</th>
          <th scope="col"${current ? ' aria-sort="descending"' : ""}>Reports</th>
          <th scope="col">Years</th>
          <th scope="col">Subjects</th>
          <th scope="col">Council funding sponsored</th>
        </tr></thead>
        <tbody>${items}</tbody>
      </table>
    </div>
  </section>`;
}

// Profile content is replaced during navigation. The handlers resolve their
// controls from the current section, so there are no listeners on retired rows.
export function handleLobbyTableControl(event) {
  const control = event.target?.closest?.(
    event.type === "change" ? "[data-lobby-funding-filter]" : "[data-lobby-show-all]",
  );
  if (!control) return;
  const section = control.closest("#official-lobby");
  const filter = section.querySelector("[data-lobby-funding-filter]");
  const showAll = section.querySelector("[data-lobby-show-all]");
  const expanded = control === showAll && showAll.getAttribute("aria-expanded") !== "true";
  let matches = 0;
  for (const row of section.querySelectorAll("tbody tr")) {
    const match = !filter?.checked || row.hasAttribute("data-sponsored-funding");
    if (match) matches += 1;
    row.hidden = !match || (!expanded && matches > LOBBY_VISIBLE_ROWS);
  }
  const status = section.querySelector("[data-lobby-row-status]");
  status.textContent = lobbyRowStatus(expanded ? matches : Math.min(matches, LOBBY_VISIBLE_ROWS), matches);
  if (!showAll) return;
  showAll.hidden = matches <= LOBBY_VISIBLE_ROWS;
  showAll.setAttribute("aria-expanded", String(expanded));
  showAll.textContent = expanded ? `Show first ${LOBBY_VISIBLE_ROWS}` : `Show all ${countText(matches)}`;
}

globalThis.document?.addEventListener("change", handleLobbyTableControl);
globalThis.document?.addEventListener("click", handleLobbyTableControl);

/** CFB body only (no walk). */
function cfbSectionHTML(bag, { escapeHtml } = {}) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : (v) => String(v ?? "");
  const donors = Array.isArray(bag?.donors) ? bag.donors : [];
  if (!donors.length && !(bag?.contribution_count > 0)) return "";
  const total = bag.contribution_total != null
    ? `$${Number(bag.contribution_total).toLocaleString("en-US", { maximumFractionDigits: 0 })}`
    : null;
  const lead = total
    ? `<p class="ei-lead">${esc(String(bag.contribution_count))} contributions · ${esc(total)} total in sample</p>`
    : "";
  const items = donors.slice(0, 10).map((d) => {
    const amt = d.amount_total != null
      ? `$${Number(d.amount_total).toLocaleString("en-US", { maximumFractionDigits: 0 })}`
      : "—";
    return `<li><strong>${esc(d.donor_display)}</strong> · ${esc(amt)}</li>`;
  }).join("");
  return `<section class="official-cfb-influence" id="official-cfb" data-cfb-status="linked" aria-label="Campaign contributions">
    <div class="chain-h" id="official-cfb-heading">Campaign contributions (CFB sample)</div>
    ${lead}
    ${items ? `<ul aria-labelledby="official-cfb-heading">${items}</ul>` : ""}
  </section>`;
}

// Eager entities.mjs calls lobby then CFB with fixed call sites (home.cold wire).
// Stage lobby so CFB can emit walk+lobby+cfb without growing the cold island.
let _lobbyStage = null;

/** Lobby client table stages for the CFB flush, which emits both sections. */
export function renderLobbyInfluenceHTML(bag, opts = {}) {
  _lobbyStage = { bag, opts };
  return "";
}

/**
 * Campaign finance + flush staged lobby + optional walk strip.
 * Official pages always call lobby then CFB, so this is the single emit point.
 */
export function renderCfbInfluenceHTML(bag, opts = {}) {
  const staged = _lobbyStage;
  _lobbyStage = null;
  const lobbyBag = staged?.bag;
  const escapeHtml = opts.escapeHtml || staged?.opts?.escapeHtml;
  const translate = opts.translate || staged?.opts?.translate;
  const lobby = lobbySectionHTML(lobbyBag, { escapeHtml, translate });
  const hasCfb = Array.isArray(bag?.donors) && bag.donors.length > 0
    || Number(bag?.contribution_count) > 0;
  // Votes panel root id is already on the official card (#official-skim).
  const walk = renderOfficialWalkHTML({
    hasLobby: Boolean(lobby),
    hasCfb,
    hasVotes: opts.hasVotes === true,
    officialId: opts.officialId,
  });
  return walk
    + lobby
    + cfbSectionHTML(bag, { escapeHtml });
}

export function lobbyEdgesForId(lookup, personId) {
  const id = clean(personId).replace(/^official:/, "");
  const bag = lookup?.by_person_id?.[id];
  return bag && Array.isArray(bag.edges) ? bag.edges : [];
}

export function cfbForId(lookup, personId) {
  const id = clean(personId).replace(/^official:/, "");
  return lookup?.by_person_id?.[id] || null;
}
