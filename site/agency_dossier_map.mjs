/**
 * Above-the-fold connected-record map for an agency profile.
 *
 * Each tile reads one named measure and keeps that measure's own date.
 * A consulted source with no rows is "0 observed". A source that was not
 * consulted, or a count that is not an integer, is "Not available".
 * Those two states stay distinct: a missing join is not a measured zero.
 */

import { formatBridgeHref, resolveProcurementBridge } from "./external_bridge.mjs";
import { formatHumanDate } from "./human_date.mjs";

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
        next_close: dayOf(open.next_close),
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
        board_count: integerOrNull(budget.board_count),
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
  const publisherVintage = fiscal.status === "matched" ? (fiscal.provenance?.fiscal_source?.publisher_vintage || null) : null;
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

/*
 * The summary that opens an agency page: one row per kind of record the agency
 * actually has, each a link to the section or list that holds it. A kind with
 * no records, or whose count could not be read, is left out rather than shown
 * as zero. Every number sits beside the noun it really counts.
 */
const SUMMARY_ROW_ORDER = Object.freeze([
  "buying_now",
  "contracts",
  "board_requests",
  "rules_mandates",
  "hearings",
]);

const SUMMARY_LABELS = Object.freeze({
  buying_now: ["agency_summary_buying_now", "Buying now"],
  contracts: ["agency_summary_contracts", "Contracts"],
  board_requests: ["agency_summary_board_requests", "What boards asked it for"],
  rules_mandates: ["agency_summary_rules", "Rules and mandates"],
  hearings: ["agency_summary_hearings", "Hearings"],
});

// [key stem, singular, plural]: the stem gets _one or _other in the catalog.
const SUMMARY_NOUNS = Object.freeze({
  open: ["agency_summary_open", "open solicitation", "open solicitations"],
  registered: ["agency_summary_registered", "registered contract", "registered contracts"],
  contract_records: ["agency_summary_contract_records", "contract record", "contract records"],
  requests: ["agency_summary_requests", "budget request", "budget requests"],
  boards: ["agency_summary_boards", "community board", "community boards"],
  rules: ["agency_summary_rule", "rule", "rules"],
  mandates: ["agency_summary_mandate", "mandate", "mandates"],
  upcoming: ["agency_summary_upcoming", "upcoming meeting or hearing", "upcoming meetings and hearings"],
  meetings: ["agency_summary_meetings", "meeting or hearing", "meetings and hearings"],
});

function positive(value) {
  return Number.isInteger(value) && value > 0;
}

function phrase(key, text) {
  return `<span data-i18n="${esc(key)}">${esc(text)}</span>`;
}

function counted(count, nounId) {
  const [stem, one, other] = SUMMARY_NOUNS[nounId];
  return `${esc(grouped(count))} ${count === 1 ? phrase(`${stem}_one`, one) : phrase(`${stem}_other`, other)}`;
}

function dayText(day) {
  const text = formatHumanDate(day);
  return text ? `<time datetime="${esc(day)}">${esc(text)}</time>` : "";
}

function asOfPart(day) {
  const text = dayText(day);
  return text ? `${phrase("as_of_date_control", "As of")} ${text}` : "";
}

function tileById(map, id) {
  return map.tiles.find((entry) => entry.id === id) || null;
}

function buyingNowRow(entry) {
  if (!entry || entry.state !== "measured" || !positive(entry.raw.count)) return null;
  const parts = [counted(entry.raw.count, "open")];
  const close = entry.raw.next_close ? dayText(entry.raw.next_close) : "";
  if (close) parts.push(`${phrase("agency_summary_next_closes", "next closes")} ${close}`);
  return { id: "buying_now", href: entry.href, parts, vintage: entry.vintage };
}

function contractsRow(entry) {
  if (!entry || entry.state !== "measured") return null;
  const raw = entry.raw;
  if (Object.prototype.hasOwnProperty.call(raw, "registered_contract_count")) {
    const parts = [];
    if (positive(raw.registered_contract_count)) parts.push(counted(raw.registered_contract_count, "registered"));
    const dollars = raw.current_registered_value;
    if (Number.isFinite(dollars) && dollars > 0) {
      const year = Number.isInteger(Number(raw.fiscal_year)) && raw.fiscal_year != null
        ? ` ${phrase("agency_summary_registered_in_year", "registered in fiscal year")} ${esc(String(raw.fiscal_year))}`
        : "";
      parts.push(`${esc(currency(dollars))}${year}`);
    }
    if (!parts.length) return null;
    return { id: "contracts", href: entry.href, parts, vintage: entry.vintage };
  }
  if (!positive(raw.count)) return null;
  return { id: "contracts", href: entry.href, parts: [counted(raw.count, "contract_records")], vintage: entry.vintage };
}

function boardRequestsRow(entry) {
  if (!entry || entry.state !== "measured" || !positive(entry.raw.request_count)) return null;
  const parts = [counted(entry.raw.request_count, "requests")];
  if (positive(entry.raw.board_count)) parts.push(counted(entry.raw.board_count, "boards"));
  return { id: "board_requests", href: entry.href, parts, vintage: entry.vintage };
}

function rulesMandatesRow(entry) {
  if (!entry || entry.state !== "measured") return null;
  const parts = [];
  if (positive(entry.raw.rules_count)) parts.push(counted(entry.raw.rules_count, "rules"));
  if (positive(entry.raw.obligations_count)) parts.push(counted(entry.raw.obligations_count, "mandates"));
  if (!parts.length) return null;
  return { id: "rules_mandates", href: entry.href, parts, vintage: entry.vintage };
}

function hearingsRow(entry) {
  if (!entry) return null;
  if (entry.state === "measured" && positive(entry.raw.count)) {
    return { id: "hearings", href: entry.href, parts: [counted(entry.raw.count, "upcoming")], vintage: entry.vintage };
  }
  // No upcoming count, but the agency still has linked meetings: name them as
  // what they are, without calling any of them upcoming.
  const linked = entry.state === "zero" ? entry.raw.linked_count : entry.raw.count;
  if (entry.state !== "measured" && positive(linked)) {
    return { id: "hearings", href: entry.href, parts: [counted(linked, "meetings")], vintage: null };
  }
  return null;
}

/** The summary rows in reading order; kinds without records are left out. */
export function projectAgencySummaryRows(map) {
  if (!map || map.schema !== AGENCY_DOSSIER_MAP_SCHEMA) return Object.freeze([]);
  const rows = {
    buying_now: buyingNowRow(tileById(map, "open_rfps")),
    contracts: contractsRow(tileById(map, "registered_contracts")),
    board_requests: boardRequestsRow(tileById(map, "budget_requests")),
    rules_mandates: rulesMandatesRow(tileById(map, "rules_mandates")),
    hearings: hearingsRow(tileById(map, "upcoming_hearings")),
  };
  return Object.freeze(SUMMARY_ROW_ORDER.map((id) => rows[id]).filter(Boolean));
}

function renderSummaryRow(row) {
  const [labelKey, label] = SUMMARY_LABELS[row.id];
  const asOf = row.vintage ? asOfPart(row.vintage) : "";
  return `<li><a class="agency-summary-row" data-agency-summary-row="${esc(row.id)}" href="${esc(row.href)}">`
    + `<span class="agency-summary-label">${phrase(labelKey, label)}</span>`
    + `<span class="agency-summary-text">${row.parts.join('<span aria-hidden="true"> · </span>')}`
    + `${asOf ? `<span class="agency-summary-asof">${asOf}</span>` : ""}</span>`
    + `<span class="agency-summary-go" aria-hidden="true">›</span></a></li>`;
}

/**
 * The opening summary, the closed fiscal history beneath it, and the optional
 * buyer hand-off. The tile grid this replaces read every figure without its
 * noun; this reads each one as a sentence fragment.
 */
export function renderAgencySummary(map) {
  if (!map || map.schema !== AGENCY_DOSSIER_MAP_SCHEMA) return "";
  const rows = projectAgencySummaryRows(map);
  const summary = rows.length
    ? `<section class="agency-summary" data-agency-summary="1" aria-labelledby="agency-summary-heading"><h2 id="agency-summary-heading" data-i18n="agency_summary_heading">Records at a glance</h2><ul class="agency-summary-rows">${rows.map(renderSummaryRow).join("")}</ul></section>`
    : "";
  const strip = map.fiscal_strip;
  const fiscal = strip?.lines?.length
    ? `<section class="agency-dossier-fiscal" data-agency-dossier-fiscal="${esc(strip.state)}" aria-labelledby="agency-dossier-fiscal-heading"><details class="agency-fold" data-agency-fold="fiscal-history"><summary class="agency-fold-summary"><h2 id="agency-dossier-fiscal-heading">Fiscal history</h2></summary>${strip.lines.map((line) => `<p class="agency-dossier-fiscal-line" data-source-field="${esc(line.source_field)}" data-vintage="${esc(strip.publisher_vintage || `FY${line.fiscal_year}`)}">${esc(line.text)}</p>`).join("")}${strip.year_span ? `<p class="agency-dossier-fiscal-span">IBO fiscal years ${esc(strip.year_span)}.</p>` : ""}${strip.href ? `<p><a data-agency-dossier-jump href="${esc(strip.href)}">Open the fiscal table</a></p>` : ""}</details></section>`
    : "";
  const buyer = map.buyer
    ? `<p class="agency-dossier-buyer"><a href="${esc(map.buyer.href)}">${esc(map.buyer.label)} <span aria-hidden="true">→</span></a></p>`
    : "";
  if (!summary && !fiscal && !buyer) return "";
  return `<div data-agency-dossier="1">${summary}${fiscal}${buyer}</div>`;
}

export const AGENCY_SUMMARY_ROW_ORDER = SUMMARY_ROW_ORDER;
export const AGENCY_DOSSIER_TILE_IDS = TILE_IDS;
export { AGENCY_DOSSIER_MAP_SCHEMA };
