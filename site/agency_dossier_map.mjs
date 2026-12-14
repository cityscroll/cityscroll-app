/**
 * Above-the-fold connected-record map for an agency profile.
 *
 * Each tile reads one named measure and keeps that measure's own date.
 * A consulted source with no rows is "0 observed". A source that was not
 * consulted, or a count that is not an integer, is "Not available".
 * Those two states stay distinct: a missing join is not a measured zero.
 */

import { formatBridgeHref, resolveProcurementBridge } from "./external_bridge.mjs";

const AGENCY_DOSSIER_MAP_SCHEMA = "cityscroll.agency_dossier_map.v1";
const BUYER_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TILE_IDS = Object.freeze([
  "open_rfps",
  "registered_contracts",
  "vendors",
  "rules_mandates",
  "budget_requests",
  "upcoming_hearings",
]);

const esc = (value) => String(value ?? "").replace(/[<>&"']/g, (char) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
}[char]));

function dayOf(value) {
  const match = String(value ?? "").match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
}

function categoryById(view, id) {
  return (Array.isArray(view?.categories) ? view.categories : []).find((category) => category?.id === id) || null;
}

function integerOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function grouped(value) {
  return Number(value).toLocaleString("en-US");
}

function currency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return `$${number.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

function consultedCount(category) {
  if (!category) return null;
  if (category.status === "unknown" || category.status === "not_yet_ingested") return null;
  return integerOrNull(category.count);
}

function tile(fields) {
  return Object.freeze({
    id: fields.id,
    label: fields.label,
    figure: fields.figure,
    detail: fields.detail || "",
    vintage: fields.vintage || null,
    href: fields.href,
    source_field: fields.sourceField,
    state: fields.state,
    mwbe: fields.mwbe || null,
    raw: Object.freeze(fields.raw || {}),
  });
}

function unavailableTile(id, label, href, sourceField, raw = {}, detail = "") {
  return tile({
    id,
    label,
    figure: "Not available",
    detail,
    vintage: null,
    href,
    sourceField,
    state: "unavailable",
    raw,
  });
}

function countTile({ id, label, count, detail, vintage, href, sourceField, raw, mwbe = null }) {
  return tile({
    id,
    label,
    figure: count === 0 ? "0 observed" : grouped(count),
    detail,
    vintage: dayOf(vintage),
    href,
    sourceField,
    state: count === 0 ? "zero" : "measured",
    mwbe,
    raw,
  });
}

function openRfpsTile(contracts, view) {
  const href = "#agency-section-contracts";
  const sourceField = "categories.contracts.open_solicitations.count";
  const open = contracts?.open_solicitations;
  const projected = Boolean(view?.as_of?.day);
  if (!projected && open?.consulted === true && Number.isInteger(open.count)) {
    return countTile({
      id: "open_rfps",
      label: "Open RFPs",
      count: open.count,
      detail: "Open solicitations",
      vintage: open.as_of,
      href,
      sourceField,
      raw: {
        consulted: true,
        count: open.count,
        as_of: open.as_of ?? null,
        source_system: open.source_system ?? null,
        total: open.total ?? null,
      },
    });
  }
  if (contracts?.universe === "open") {
    const count = consultedCount(contracts);
    if (count !== null) {
      return countTile({
        id: "open_rfps",
        label: "Open RFPs",
        count,
        detail: "Open solicitations",
        vintage: projected ? view.as_of.day : contracts.as_of,
        href,
        sourceField: "categories.contracts.count",
        raw: {
          consulted: true,
          count,
          as_of: contracts.as_of ?? null,
          universe: "open",
          total: contracts.total_count ?? count,
        },
      });
    }
  }
  return unavailableTile("open_rfps", "Open RFPs", href, sourceField, {
    consulted: open?.consulted === true,
    count: integerOrNull(open?.count),
    as_of: open?.as_of ?? null,
    source_system: open?.source_system ?? null,
    total: open?.total ?? null,
    universe: contracts?.universe ?? null,
  });
}

function latestRegisteredYear(fiscal) {
  const years = Array.isArray(fiscal?.years) ? fiscal.years : [];
  let best = null;
  for (const row of years) {
    const value = row?.current_registered_value != null && Number.isFinite(Number(row.current_registered_value))
      ? Number(row.current_registered_value) : null;
    const count = integerOrNull(row?.registered_contract_count);
    if (value === null && count === null) continue;
    if (!best || Number(row.fiscal_year) > Number(best.fiscal_year)) {
      best = { fiscal_year: row.fiscal_year, current_registered_value: value, registered_contract_count: count };
    }
  }
  return best;
}

function registeredContractsTile(contracts, fiscal) {
  const hrefFiscal = "#agency-fiscal-context";
  const hrefContracts = "#agency-section-contracts";
  const registered = latestRegisteredYear(fiscal);
  const snapshot = dayOf(fiscal?.provenance?.registered_contract_source?.snapshot_date);
  const linkedUniverse = contracts?.universe === "linked" || contracts?.universe == null;
  const linkedCount = contracts?.universe === "open" ? null : (linkedUniverse ? consultedCount(contracts) : null);
  const linkedAsOf = dayOf(contracts?.as_of);
  if (registered && (registered.current_registered_value !== null || registered.registered_contract_count !== null)) {
    const dollars = registered.current_registered_value;
    const count = registered.registered_contract_count;
    const figure = dollars !== null ? currency(dollars) : (count === 0 ? "0 observed" : grouped(count));
    const parts = [];
    if (dollars !== null && count !== null) parts.push(`${grouped(count)} registered contracts`);
    if (registered.fiscal_year != null) parts.push(`FY${registered.fiscal_year}`);
    if (linkedCount !== null) parts.push(`${grouped(linkedCount)} linked contract records`);
    const registeredPositive = (dollars !== null && dollars > 0) || (count !== null && count > 0);
    return tile({
      id: "registered_contracts",
      label: "Registered contracts",
      figure: figure || "Not available",
      detail: parts.join(" · "),
      vintage: snapshot,
      href: hrefFiscal,
      sourceField: dollars !== null
        ? "fiscal_context.years.current_registered_value"
        : "fiscal_context.years.registered_contract_count",
      state: figure ? (registeredPositive ? "measured" : "zero") : "unavailable",
      raw: {
        current_registered_value: dollars,
        registered_contract_count: count,
        fiscal_year: registered.fiscal_year ?? null,
        snapshot_date: snapshot,
        linked_count: linkedCount,
        linked_as_of: linkedAsOf,
      },
    });
  }
  if (linkedCount !== null) {
    return countTile({
      id: "registered_contracts",
      label: "Contracts",
      count: linkedCount,
      detail: contracts?.universe === "linked" ? "Linked contract records" : "Contract records",
      vintage: contracts?.as_of,
      href: hrefContracts,
      sourceField: "categories.contracts.count",
      raw: {
        count: linkedCount,
        as_of: contracts?.as_of ?? null,
        universe: contracts?.universe ?? null,
        method: contracts?.method ?? null,
      },
    });
  }
  return unavailableTile(
    "registered_contracts",
    "Registered contracts",
    hrefFiscal,
    "fiscal_context.years.current_registered_value",
    {
      current_registered_value: null,
      registered_contract_count: null,
      snapshot_date: snapshot,
      universe: contracts?.universe ?? null,
    },
  );
}

function vendorShare(vendors) {
  const raw = vendors?.mwbe_share_percent;
  if (!Number.isFinite(Number(raw))) return null;
  const percent = Number(raw);
  if (percent < 0 || percent > 100) return null;
  return percent;
}

function vendorsTile(vendors, view) {
  const href = "#agency-section-vendors";
  const sourceField = "categories.vendors.count";
  const count = consultedCount(vendors);
  if (count === null) {
    return unavailableTile("vendors", "Vendors", href, sourceField, {
      count: integerOrNull(vendors?.count),
      status: vendors?.status ?? null,
      method: vendors?.method ?? null,
    });
  }
  const share = vendorShare(vendors);
  const projected = Boolean(view?.as_of?.day);
  const topList = vendors?.method === "agency_vendor_awards_12mo_v1" && !projected;
  const detail = topList
    ? "Top vendors by award value, last 12 months"
    : "Listed vendors";
  return countTile({
    id: "vendors",
    label: "Vendors",
    count,
    detail: share === null ? detail : `${detail} · M/WBE share ${grouped(share)}%`,
    vintage: vendors?.as_of,
    href,
    sourceField,
    mwbe: share === null ? "not_observed" : "observed",
    raw: {
      count,
      as_of: vendors?.as_of ?? null,
      window_start: vendors?.window_start ?? null,
      method: vendors?.method ?? null,
      mwbe_share_percent: share,
    },
  });
}

function rulesMandatesTile(rules, obligations) {
  const rulesCount = consultedCount(rules);
  const mandateCount = consultedCount(obligations);
  const sourceField = "categories.rules.count+categories.obligations.count";
  if (rulesCount === null || mandateCount === null) {
    return unavailableTile("rules_mandates", "Rules and mandates", "#agency-section-rules", sourceField, {
      rules_count: rulesCount,
      obligations_count: mandateCount,
      rules_as_of: rules?.as_of ?? null,
      obligations_as_of: obligations?.as_of ?? null,
    });
  }
  const rulesDay = dayOf(rules?.as_of);
  const mandateDay = dayOf(obligations?.as_of);
  const sameDay = rulesDay && mandateDay && rulesDay === mandateDay;
  const detail = sameDay || (!rulesDay && !mandateDay)
    ? `${grouped(rulesCount)} rules · ${grouped(mandateCount)} mandates`
    : `${grouped(rulesCount)} rules${rulesDay ? ` as of ${rulesDay}` : ""} · ${grouped(mandateCount)} mandates${mandateDay ? ` as of ${mandateDay}` : ""}`;
  const href = rulesCount > 0
    ? "#agency-section-rules"
    : mandateCount > 0
      ? "#agency-statutory-mandates"
      : "#mandates-conformance";
  return countTile({
    id: "rules_mandates",
    label: "Rules and mandates",
    count: rulesCount + mandateCount,
    detail,
    vintage: sameDay ? rulesDay : (rulesDay && !mandateDay ? rulesDay : (!rulesDay && mandateDay ? mandateDay : null)),
    href,
    sourceField,
    raw: {
      rules_count: rulesCount,
      obligations_count: mandateCount,
      rules_as_of: rules?.as_of ?? null,
      obligations_as_of: obligations?.as_of ?? null,
    },
  });
}

function itemDay(item) {
  return dayOf(item?.date || item?.when || item?.event_date);
}

function upcomingHearingsTile(meetings) {
  const href = "#agency-section-meetings";
  const sourceField = "categories.meetings.items.date";
  const total = consultedCount(meetings);
  if (total === null) {
    return unavailableTile("upcoming_hearings", "Upcoming hearings", href, sourceField, {
      count: integerOrNull(meetings?.count),
      total_count: integerOrNull(meetings?.total_count),
      status: meetings?.status ?? null,
    });
  }
  if (total === 0) {
    return countTile({
      id: "upcoming_hearings",
      label: "Upcoming hearings",
      count: 0,
      detail: "Hearings and meetings",
      vintage: meetings?.as_of,
      href,
      sourceField,
      raw: { count: 0, total_count: integerOrNull(meetings?.total_count), as_of: meetings?.as_of ?? null },
    });
  }
  const items = Array.isArray(meetings?.items) ? meetings.items : [];
  const reportedTotal = integerOrNull(meetings?.total_count) ?? total;
  const asOf = dayOf(meetings?.as_of);
  const fullSet = reportedTotal <= items.length;
  const dated = items.length > 0 && items.every((item) => itemDay(item));
  if (!fullSet || !dated || !asOf) {
    return unavailableTile(
      "upcoming_hearings",
      "Upcoming hearings",
      href,
      sourceField,
      {
        count: total,
        total_count: reportedTotal,
        preview_count: items.length,
        as_of: meetings?.as_of ?? null,
        dated,
      },
      `${grouped(total)} linked meetings`,
    );
  }
  const upcoming = items.filter((item) => itemDay(item) >= asOf).length;
  return countTile({
    id: "upcoming_hearings",
    label: "Upcoming hearings",
    count: upcoming,
    detail: "Hearings and meetings on or after the record date",
    vintage: asOf,
    href,
    sourceField,
    raw: { count: upcoming, linked_count: total, as_of: asOf },
  });
}

function budgetRequestsTile(budget) {
  const href = "#agency-budget-requests";
  const sourceField = "budget_requests.request_count";
  const vintage = budget?.source?.as_of ?? null;
  if (!budget || budget.state === "unavailable" || budget.state == null) {
    return unavailableTile("budget_requests", "Budget requests", href, sourceField, {
      state: budget?.state ?? null,
      request_count: integerOrNull(budget?.request_count),
      as_of: vintage,
    });
  }
  if (budget.state === "none_recorded") {
    return countTile({
      id: "budget_requests",
      label: "Budget requests",
      count: 0,
      detail: "Community board requests",
      vintage,
      href,
      sourceField,
      raw: { state: "none_recorded", request_count: 0, as_of: vintage },
    });
  }
  if (budget.state === "available" && Number.isInteger(budget.request_count)) {
    return countTile({
      id: "budget_requests",
      label: "Budget requests",
      count: budget.request_count,
      detail: "Community board requests",
      vintage,
      href,
      sourceField,
      raw: {
        state: "available",
        request_count: budget.request_count,
        as_of: vintage,
      },
    });
  }
  return unavailableTile("budget_requests", "Budget requests", href, sourceField, {
    state: budget.state ?? null,
    request_count: integerOrNull(budget.request_count),
    as_of: vintage,
  });
}

function latestFiscalRow(years, key) {
  let best = null;
  for (const row of years) {
    // A missing figure is null, and Number(null) is 0: test the raw value so a
    // year the publisher did not report never reads as a measured zero.
    if (row?.[key] == null || !Number.isFinite(Number(row[key]))) continue;
    if (!best || Number(row.fiscal_year) > Number(best.fiscal_year)) best = row;
  }
  return best;
}

function yearSpan(years) {
  const list = (Array.isArray(years) ? years : []).map((year) => Number(year)).filter((year) => Number.isInteger(year));
  if (!list.length) return "";
  const sorted = [...list].sort((left, right) => left - right);
  return sorted.length === 1 ? `FY${sorted[0]}` : `FY${sorted[0]}–FY${sorted[sorted.length - 1]}`;
}

function projectFiscalStrip(fiscal) {
  if (!fiscal || typeof fiscal !== "object") {
    return Object.freeze({
      state: "unavailable",
      lines: Object.freeze([]),
      year_span: "",
      href: null,
      publisher_vintage: null,
    });
  }
  const years = Array.isArray(fiscal.years) ? fiscal.years : [];
  const publisherVintage = fiscal.status === "matched" ? "FY2022" : null;
  const lines = [];
  const spending = latestFiscalRow(years, "ibo_actual_expenditures");
  if (spending) {
    const figure = currency(spending.ibo_actual_expenditures);
    lines.push(Object.freeze({
      label: "IBO actual expenditures",
      figure,
      fiscal_year: spending.fiscal_year,
      source_field: "fiscal_context.years.ibo_actual_expenditures",
      text: publisherVintage
        ? `IBO actual expenditures, FY${spending.fiscal_year}: ${figure}. Publisher vintage ${publisherVintage}.`
        : `IBO actual expenditures, FY${spending.fiscal_year}: ${figure}.`,
    }));
  }
  const staffing = latestFiscalRow(years, "ibo_staffing");
  if (staffing) {
    const figure = grouped(staffing.ibo_staffing);
    lines.push(Object.freeze({
      label: "IBO staffing",
      figure,
      fiscal_year: staffing.fiscal_year,
      source_field: "fiscal_context.years.ibo_staffing",
      text: publisherVintage
        ? `IBO staffing, FY${staffing.fiscal_year}: ${figure} positions. Publisher vintage ${publisherVintage}.`
        : `IBO staffing, FY${staffing.fiscal_year}: ${figure} positions.`,
    }));
  }
  return Object.freeze({
    state: lines.length ? "measured" : "unavailable",
    lines: Object.freeze(lines),
    year_span: yearSpan(fiscal.fiscal_history?.years),
    href: "#agency-fiscal-context",
    publisher_vintage: publisherVintage,
  });
}

function projectBuyerLink(view, tiles, options = {}) {
  const id = String(view?.canonical_id || view?.id || "");
  if (!BUYER_ID.test(id)) return null;
  const present = tiles.some((entry) => {
    if (entry.id !== "open_rfps" && entry.id !== "registered_contracts" && entry.id !== "vendors") return false;
    if (entry.state === "measured") return true;
    return entry.id === "registered_contracts"
      && Number.isInteger(entry.raw.linked_count)
      && entry.raw.linked_count > 0;
  });
  if (!present) return null;
  const bridge = resolveProcurementBridge(options);
  if (!bridge?.agencyHrefTemplate || !bridge?.agencyLabel) return null;
  const href = formatBridgeHref(bridge.agencyHrefTemplate, { agency_id: id });
  if (!href) return null;
  return Object.freeze({
    href,
    label: bridge.agencyLabel,
  });
}

/** Pure projection of the six tiles, the fiscal strip, and the optional buyer link. */
export function projectAgencyDossierMap(view, options = {}) {
  const contracts = categoryById(view, "contracts");
  const tiles = Object.freeze([
    openRfpsTile(contracts, view),
    registeredContractsTile(contracts, view?.fiscal_context),
    vendorsTile(categoryById(view, "vendors"), view),
    rulesMandatesTile(categoryById(view, "rules"), categoryById(view, "obligations")),
    budgetRequestsTile(view?.budget_requests),
    upcomingHearingsTile(categoryById(view, "meetings")),
  ]);
  return Object.freeze({
    schema: AGENCY_DOSSIER_MAP_SCHEMA,
    tiles,
    fiscal_strip: projectFiscalStrip(view?.fiscal_context),
    buyer: projectBuyerLink(view, tiles, options),
  });
}

export function renderAgencyPetitionDrawer(petitionHtml) {
  const html = String(petitionHtml || "").trim();
  if (!html) return "";
  return `<details class="agency-petition-drawer" data-petition-drawer="1"><summary>Take action / Petition</summary>${html}</details>`;
}

function renderTile(entry) {
  const vintage = entry.vintage
    ? `<span class="agency-dossier-vintage">As of ${esc(entry.vintage)}</span>`
    : "";
  const extraVintage = entry.id === "registered_contracts"
    && Number.isInteger(entry.raw.linked_count)
    && entry.raw.linked_as_of
    && entry.raw.linked_as_of !== entry.vintage
    ? `<span class="agency-dossier-vintage">Linked records as of ${esc(entry.raw.linked_as_of)}</span>`
    : "";
  const detail = entry.detail ? `<span class="agency-dossier-detail">${esc(entry.detail)}</span>` : "";
  const mwbe = entry.id === "vendors" ? ` data-mwbe="${esc(entry.mwbe || "not_observed")}"` : "";
  return `<li><a class="agency-dossier-tile" data-agency-dossier-tile="${esc(entry.id)}" href="${esc(entry.href)}" data-source-field="${esc(entry.source_field)}" data-vintage="${esc(entry.vintage || "")}" data-dossier-state="${esc(entry.state)}"${mwbe}><span class="agency-dossier-label">${esc(entry.label)}</span><span class="agency-dossier-figure">${esc(entry.figure)}</span>${detail}${vintage}${extraVintage}</a></li>`;
}

const DOSSIER_JUMP_SCRIPT = `<script>
(() => {
  const root = document.querySelector("[data-agency-dossier]");
  if (!root) return;
  const jump = (id) => {
    const node = id && document.getElementById(id);
    if (!node) return false;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
    return true;
  };
  root.addEventListener("click", (event) => {
    const link = event.target.closest("[data-agency-dossier-tile], [data-agency-dossier-jump]");
    if (!link || !root.contains(link)) return;
    const href = link.getAttribute("href") || "";
    if (!href.startsWith("#") || href.length < 2) return;
    const id = decodeURIComponent(href.slice(1));
    event.preventDefault();
    history.pushState(null, "", href);
    if (jump(id)) return;
    const host = document.getElementById("main");
    if (!host) return;
    // determinism-lint: allow clock the eight-second bound is how long the page waits for a deferred section to appear; it is not a published date.
    const started = Date.now();
    const observer = new MutationObserver(() => {
      // determinism-lint: allow clock same browser-side wait bound as the start instant above; it disconnects the observer and does not render a date.
      if (jump(id) || Date.now() - started > 8000) observer.disconnect();
    });
    observer.observe(host, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 8000);
  });
})();
</script>`;

export function renderAgencyDossier(map) {
  if (!map || map.schema !== AGENCY_DOSSIER_MAP_SCHEMA) return "";
  const tiles = TILE_IDS.map((id) => map.tiles.find((entry) => entry.id === id)).filter(Boolean);
  if (tiles.length !== TILE_IDS.length) return "";
  const strip = map.fiscal_strip;
  const lines = strip?.lines?.length
    ? strip.lines.map((line) => `<p class="agency-dossier-fiscal-line" data-source-field="${esc(line.source_field)}" data-vintage="${esc(strip.publisher_vintage || `FY${line.fiscal_year}`)}">${esc(line.text)}</p>`).join("")
    : `<p class="agency-dossier-figure" data-source-field="fiscal_context" data-vintage="">Not available</p>`;
  const span = strip?.year_span ? `<p class="agency-dossier-fiscal-span">IBO fiscal years ${esc(strip.year_span)}.</p>` : "";
  const tableLink = strip?.href
    ? `<p><a data-agency-dossier-jump href="${esc(strip.href)}">Open the fiscal table</a></p>`
    : "";
  const buyer = map.buyer
    ? `<p class="agency-dossier-buyer"><a href="${esc(map.buyer.href)}">${esc(map.buyer.label)} <span aria-hidden="true">→</span></a></p>`
    : "";
  return `<div data-agency-dossier="1"><section class="agency-dossier-map" data-agency-dossier-map="1" aria-labelledby="agency-dossier-map-heading"><h2 id="agency-dossier-map-heading">Connected public records</h2><p class="agency-dossier-map-intro">Each tile uses a published count and its own date.</p><ol class="agency-dossier-grid">${tiles.map(renderTile).join("")}</ol></section><section class="agency-dossier-fiscal" data-agency-dossier-fiscal="${esc(strip?.state || "unavailable")}" aria-labelledby="agency-dossier-fiscal-heading"><h2 id="agency-dossier-fiscal-heading">Fiscal history</h2>${lines}${span}${tableLink}</section>${buyer}${DOSSIER_JUMP_SCRIPT}</div>`;
}

export const AGENCY_DOSSIER_TILE_IDS = TILE_IDS;
export { AGENCY_DOSSIER_MAP_SCHEMA };
