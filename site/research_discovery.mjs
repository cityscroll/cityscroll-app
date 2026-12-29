/**
 * Contextual discovery projection for existing research utilities.
 *
 * This is not a second capability registry. Each family's presence is tied to a
 * real handler and source state; missing optional data yields omission, never an
 * empty panel or fabricated success. Optional utilities render inside the shared
 * More tools disclosure so quiet notice tools can compose the same region.
 */

import { GUIDE_HELP, renderGuideHelpLink } from "./guide_contextual_links.mjs";
import { analyticalDrillThroughHref } from "./analytical_projection.mjs";
import { asOfHref } from "./civic_time_ledger.mjs";
import { AFFORDANCE_ACTION_ROLES, affordanceActionRole } from "./affordance_grammar.mjs";

export const MORE_TOOLS_LABEL_KEY = "more_tools_label";
export const MORE_TOOLS_LABEL = "More tools";
export const MORE_TOOLS_REGION_ATTR = "data-more-tools-region";
export const RESEARCH_TASK_ENTRANCES_ID = "research-task-entrances";

/** Capability families this projection can place beside an eligible record. */
export const RESEARCH_CAPABILITY_FAMILIES = Object.freeze({
  evidence: Object.freeze({
    id: "evidence",
    label: "Check connection evidence",
    handler: "site/graph_edge_provenance.mjs",
    guideTopic: "connection",
    role: AFFORDANCE_ACTION_ROLES.inspect,
  }),
  asOf: Object.freeze({
    id: "asOf",
    label: "Look at records as of a day",
    handler: "site/civic_time_ledger.mjs",
    guideTopic: "asOf",
    role: AFFORDANCE_ACTION_ROLES.navigate,
  }),
  comparative: Object.freeze({
    id: "comparative",
    label: "Compare related contracts",
    handler: "capabilities/contracts_analysis.mjs",
    guideTopic: null,
    role: AFFORDANCE_ACTION_ROLES.navigate,
  }),
  share: Object.freeze({
    id: "share",
    label: "Share or copy this link",
    handler: "ops/first-class-refresh/application-runtime-release-pin.json",
    guideTopic: null,
    role: AFFORDANCE_ACTION_ROLES.inspect,
  }),
  saveSearch: Object.freeze({
    id: "saveSearch",
    label: "Save this search",
    handler: "ops/first-class-refresh/application-runtime-release-pin.json",
    guideTopic: null,
    role: AFFORDANCE_ACTION_ROLES.inspect,
  }),
  collection: Object.freeze({
    id: "collection",
    label: "Collect and export records",
    handler: "ops/first-class-refresh/application-runtime-release-pin.json",
    guideTopic: "emptyCollection",
    role: AFFORDANCE_ACTION_ROLES.inspect,
  }),
  export: Object.freeze({
    id: "export",
    label: "Export a spreadsheet",
    handler: "ops/first-class-refresh/application-runtime-release-pin.json",
    guideTopic: null,
    role: AFFORDANCE_ACTION_ROLES.inspect,
  }),
  print: Object.freeze({
    id: "print",
    label: "Print or save as PDF",
    handler: "ops/first-class-refresh/application-runtime-release-pin.json",
    guideTopic: null,
    role: AFFORDANCE_ACTION_ROLES.inspect,
  }),
});

/**
 * Relation pivot beside the evidence inspector: follow the documented links of
 * one record from either end. It is offered only when the caller names both the
 * surface that renders the trace and a record with a reviewed link.
 */
export const CONNECTIONS_TOOL = Object.freeze({
  id: "connections",
  label: "Follow documented connections",
  handler: "site/research_connections.mjs",
  guideTopic: "connection",
  role: AFFORDANCE_ACTION_ROLES.navigate,
});

/**
 * Data Hub dataset entry for a reproducible query: the scoped URL names a
 * release and its digest, and the entry offers the receipt, approved partition
 * links and the offline recipe. Offered only for a caller-built scoped URL.
 */
export const REPLAY_TOOL = Object.freeze({
  id: "replay",
  label: "Reproduce this query",
  handler: "site/research_replay.mjs",
  guideTopic: null,
  role: AFFORDANCE_ACTION_ROLES.navigate,
});

/** Query keys the connection trace reads; a return to scope drops them. */
export const CONNECTIONS_QUERY_KEYS = Object.freeze(["cx_from", "cx_dir", "cx_kind", "cx_return"]);

const FAMILY_ORDER = Object.freeze([
  "evidence",
  "asOf",
  "comparative",
  "share",
  "saveSearch",
  "collection",
  "export",
  "print",
]);

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function clean(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function translate(key, fallback, translateFn) {
  if (typeof translateFn === "function") {
    try {
      const label = translateFn(key);
      if (label) return label;
    } catch {
      /* keep fallback */
    }
  }
  return fallback;
}

/**
 * Exact comparative-analysis entrance. Preserves agency and optional fiscal-year /
 * measure filters already represented by the caller; invents nothing from absence.
 */
export function comparativeAnalysisHref({
  agency = null,
  primeVendor = null,
  fiscalYear = null,
  measure = null,
  industry = null,
  awardMethod = null,
  amountBand = null,
} = {}) {
  const buyer = clean(agency);
  const vendor = clean(primeVendor);
  // Comparative analysis needs at least one population dimension the contracts
  // projection can honor. Do not invent a buyer or vendor from absence.
  if (!buyer && !vendor) return null;
  const href = analyticalDrillThroughHref({
    agency: buyer || undefined,
    prime_vendor: vendor || undefined,
    registration_fiscal_year: fiscalYear == null || fiscalYear === "" ? undefined : fiscalYear,
    industry: clean(industry) || undefined,
    award_method: clean(awardMethod) || undefined,
    contract_amount_band: clean(amountBand) || undefined,
  });
  if (!href) return null;
  if (!clean(measure)) return href;
  const url = new URL(href, "https://cityscroll.org");
  url.searchParams.set("ap_measure", clean(measure));
  return `${url.pathname}${url.search}`;
}

/** Evidence inspector entrance that keeps relation identity in the claim query. */
export function evidenceContextHref({ path = null, claimId = null } = {}) {
  const base = clean(path);
  const claim = clean(claimId);
  // #edge-provenance stays closed unless a real ?claim= is selected; never emit
  // a bare fragment link that lands on a hidden, empty panel.
  if (!base || !claim) return null;
  const url = new URL(base, "https://cityscroll.org");
  url.searchParams.set("claim", claim);
  url.hash = `claim-${encodeURIComponent(claim)}`;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** A same-site path a reader may return to; anything else is refused. */
export function safeReturnPath(value) {
  const path = clean(value);
  if (!path || !path.startsWith("/") || path.startsWith("//") || /[\\\s]/.test(path)) return null;
  return path;
}

/**
 * Connection-trace entrance. Keeps the record, direction and link kind in the
 * query and carries the originating scope so the reader can return to it.
 */
export function connectionsContextHref({
  path = null,
  subject = null,
  direction = "both",
  kind = null,
  returnTo = null,
} = {}) {
  const base = safeReturnPath(path);
  const record = clean(subject);
  if (!base || !record || !/^[a-z][a-z-]{1,31}:[^\s]{1,120}$/.test(record)) return null;
  if (!["out", "in", "both"].includes(direction)) return null;
  const url = new URL(base, "https://cityscroll.org");
  for (const key of CONNECTIONS_QUERY_KEYS) url.searchParams.delete(key);
  url.searchParams.set("cx_from", record);
  url.searchParams.set("cx_dir", direction);
  if (clean(kind)) url.searchParams.set("cx_kind", clean(kind));
  const back = safeReturnPath(returnTo);
  if (back) url.searchParams.set("cx_return", back);
  return `${url.pathname}${url.search}#research-connections`;
}

/**
 * Reproducible-query entrance. Accepts only a same-site scoped URL that pins a
 * dataset, a release and its digest; an unpinned query is never offered.
 */
export function replayContextHref(href) {
  const path = safeReturnPath(href);
  if (!path) return null;
  const url = new URL(path, "https://cityscroll.org");
  const pinned = ["rq_dataset", "rq_release", "rq_digest"].every((key) => clean(url.searchParams.get(key)));
  if (!pinned || !/^[a-f0-9]{64}$/.test(url.searchParams.get("rq_digest"))) return null;
  return `${url.pathname}${url.search}#research-replay`;
}

/** As-of entrance that only emits a day the caller already supports. */
export function asOfContextHref({ path = null, asOfDay = null } = {}) {
  const base = clean(path);
  if (!base) return null;
  const day = clean(asOfDay);
  if (!day) return asOfHref(base, null);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return asOfHref(base, day);
}

/**
 * Project which research families a surface may offer.
 *
 * `context` fields are caller-supplied facts about handlers and source state:
 * - surface: notice | matter | agency | vendor | institution | search | guide | api
 * - hasShareHandler, hasSaveSearchHandler, hasCollectionHandler, hasExportHandler, hasPrintHandler
 * - evidencePath / evidenceClaimId
 * - asOfPath / asOfDay / asOfSupported
 * - comparativeAgency / comparativeVendor / comparativeFiscalYear / comparativeMeasure
 * - connectionsPath / connectionsSubject / connectionsDirection / connectionsReturnTo
 * - replayHref (scoped reproducible-query URL)
 */
export function projectResearchTools(context = {}) {
  const surface = clean(context.surface) || "record";
  const available = [];

  const evidenceHref = evidenceContextHref({
    path: context.evidencePath,
    claimId: context.evidenceClaimId,
  });
  if (evidenceHref) {
    available.push({
      ...RESEARCH_CAPABILITY_FAMILIES.evidence,
      href: evidenceHref,
      eligible: true,
    });
  } else if (context.requireEvidence === true) {
    available.push({ ...RESEARCH_CAPABILITY_FAMILIES.evidence, href: null, eligible: false });
  }

  const connectionsHref = connectionsContextHref({
    path: context.connectionsPath,
    subject: context.connectionsSubject,
    direction: context.connectionsDirection || "both",
    kind: context.connectionsKind,
    returnTo: context.connectionsReturnTo,
  });
  if (connectionsHref) {
    available.push({ ...CONNECTIONS_TOOL, href: connectionsHref, eligible: true });
  } else if (context.requireConnections === true) {
    available.push({ ...CONNECTIONS_TOOL, href: null, eligible: false });
  }

  const asOfSupported = context.asOfSupported === true;
  const asOfHrefValue = asOfSupported
    ? asOfContextHref({ path: context.asOfPath, asOfDay: context.asOfDay })
    : null;
  if (asOfHrefValue) {
    available.push({
      ...RESEARCH_CAPABILITY_FAMILIES.asOf,
      href: asOfHrefValue,
      eligible: true,
    });
  } else if (context.requireAsOf === true) {
    available.push({ ...RESEARCH_CAPABILITY_FAMILIES.asOf, href: null, eligible: false });
  }

  const comparativeHref = comparativeAnalysisHref({
    agency: context.comparativeAgency,
    primeVendor: context.comparativeVendor,
    fiscalYear: context.comparativeFiscalYear,
    measure: context.comparativeMeasure,
    industry: context.comparativeIndustry,
    awardMethod: context.comparativeAwardMethod,
    amountBand: context.comparativeAmountBand,
  });
  if (comparativeHref) {
    available.push({
      ...RESEARCH_CAPABILITY_FAMILIES.comparative,
      href: comparativeHref,
      eligible: true,
    });
  } else if (context.requireComparative === true) {
    available.push({ ...RESEARCH_CAPABILITY_FAMILIES.comparative, href: null, eligible: false });
  }

  const replayHref = replayContextHref(context.replayHref);
  if (replayHref) {
    available.push({ ...REPLAY_TOOL, href: replayHref, eligible: true });
  } else if (context.requireReplay === true) {
    available.push({ ...REPLAY_TOOL, href: null, eligible: false });
  }

  const handlerFamilies = [
    ["share", context.hasShareHandler],
    ["saveSearch", context.hasSaveSearchHandler],
    ["collection", context.hasCollectionHandler],
    ["export", context.hasExportHandler],
    ["print", context.hasPrintHandler],
  ];
  for (const [id, present] of handlerFamilies) {
    if (present === true) {
      // Handler-backed utilities have no href; expose a stable action token so
      // discovery contracts can tell presence from fabricated destinations.
      available.push({ ...RESEARCH_CAPABILITY_FAMILIES[id], href: null, action: id, eligible: true });
    } else if (present === false && context[`require${id[0].toUpperCase()}${id.slice(1)}`] === true) {
      available.push({ ...RESEARCH_CAPABILITY_FAMILIES[id], href: null, action: null, eligible: false });
    }
  }

  const byId = new Map(available.map((item) => [item.id, item]));
  // The relation pivot sits directly after the evidence inspector it extends.
  // The reproducible query sits after the comparison it can reconstruct.
  const ordered = FAMILY_ORDER.flatMap((id) => {
    if (id === "evidence") return [byId.get(id), byId.get(CONNECTIONS_TOOL.id)];
    if (id === "comparative") return [byId.get(id), byId.get(REPLAY_TOOL.id)];
    return [byId.get(id)];
  }).filter(Boolean);
  return Object.freeze({
    surface,
    tools: Object.freeze(ordered),
    eligible: Object.freeze(ordered.filter((item) => item.eligible)),
    ineligible: Object.freeze(ordered.filter((item) => item.eligible === false)),
  });
}

/**
 * Native, initially closed More tools disclosure. Callers supply already-built
 * control HTML so existing IDs and handlers stay intact. Empty content omits
 * the region entirely — no empty panel. A tools projection may also be passed
 * for discovery-contract checks; href tools become links, action tools become
 * marked controls without inventing destinations.
 */
export function renderMoreToolsRegion({
  content = "",
  tools = null,
  label = MORE_TOOLS_LABEL,
  labelKey = MORE_TOOLS_LABEL_KEY,
  open = false,
  extraClass = "",
  id = null,
  translate: translateFn = globalThis.window?.t,
} = {}) {
  let body = String(content ?? "").trim();
  if (!body && Array.isArray(tools) && tools.length) {
    body = tools.filter((tool) => tool?.eligible !== false).map((tool) => {
      const text = translate(`research_tool_${tool.id}`, tool.label, translateFn);
      if (tool.href) {
        return `<a class="act research-tool-link" data-research-tool="${esc(tool.id)}" href="${esc(tool.href)}">${esc(text)}</a>`;
      }
      if (tool.action) {
        return `<span class="act research-tool-action" data-research-tool="${esc(tool.id)}" data-research-action="${esc(tool.action)}">${esc(text)}</span>`;
      }
      return "";
    }).filter(Boolean).join("");
  }
  if (!body) return "";
  const text = translate(labelKey, label, translateFn);
  const classes = ["utility-overflow", "more-tools", extraClass].filter(Boolean).join(" ");
  const openAttr = open ? " open" : "";
  const idAttr = id ? ` id="${esc(id)}"` : "";
  return `<details class="${esc(classes)}" ${MORE_TOOLS_REGION_ATTR}="1"${idAttr}${openAttr}>` +
    `<summary class="act mini more-tools-summary" data-i18n="${esc(labelKey)}">${esc(text)}</summary>` +
    `<div class="utility-overflow-content more-tools-content">${body}</div>` +
    `</details>`;
}

/**
 * Navigation links for eligible contextual research destinations. Omits
 * ineligible families so absence never becomes an empty heading.
 */
export function renderResearchNavigation(projection, {
  translate: translateFn = globalThis.window?.t,
  extraClass = "",
} = {}) {
  const links = (projection?.eligible || []).filter((tool) => tool.href);
  if (!links.length) return "";
  const items = links.map((tool) => {
    const role = affordanceActionRole({ href: tool.href }) || tool.role;
    const label = translate(`research_tool_${tool.id}`, tool.label, translateFn);
    return `<a class="act research-tool-link" data-research-tool="${esc(tool.id)}" data-affordance-role="${esc(role)}" href="${esc(tool.href)}">${esc(label)}</a>`;
  }).join("");
  const classes = ["research-tool-links", extraClass].filter(Boolean).join(" ");
  return `<div class="${esc(classes)}" data-research-navigation="1">${items}</div>`;
}

/**
 * Direct Guide / API task entrances for research utilities — not an inventory of
 * every capability, only the named how-to destinations readers already have.
 */
export function renderResearchTaskEntrances({
  translate: translateFn = globalThis.window?.t,
  includeApi = false,
} = {}) {
  const tasks = [
    { topic: "connection", family: "evidence" },
    { topic: "asOf", family: "asOf" },
    { topic: "emptyCollection", family: "collection" },
  ];
  const items = tasks.map(({ topic, family }) => {
    const help = GUIDE_HELP[topic];
    const label = translate(help.key, help.label, translateFn);
    return `<li data-research-task="${esc(family)}"><a href="${esc(help.href)}" data-i18n="${esc(help.key)}">${esc(label)}</a></li>`;
  });
  if (includeApi) {
    items.push(`<li data-research-task="comparative"><a href="/browse/contracts/?mode=award">Compare registered contracts</a></li>`);
    items.push(`<li data-research-task="api-analysis"><a href="/api.html#research-read-scope">Contracts analysis API</a></li>`);
  }
  return `<section class="research-task-entrances" id="${RESEARCH_TASK_ENTRANCES_ID}" aria-labelledby="${RESEARCH_TASK_ENTRANCES_ID}-heading">` +
    `<h2 id="${RESEARCH_TASK_ENTRANCES_ID}-heading">Research tools in context</h2>` +
    `<p>These guides open the existing evidence, history, collection and comparison tools beside the record you are already reading.</p>` +
    `<ul>${items.join("")}</ul>` +
    `${renderGuideHelpLink("connection", { extraClass: "research-task-guide" })}` +
    `</section>`;
}

/**
 * Compose primary civic actions with optional utilities inside More tools.
 * Primary markup stays outside the disclosure; optional markup is omitted when empty.
 */
export function renderRecordActionRegions({
  primaryHtml = "",
  moreToolsHtml = "",
  researchHtml = "",
  moreToolsId = null,
  translate: translateFn = globalThis.window?.t,
} = {}) {
  const primary = String(primaryHtml ?? "").trim();
  const more = renderMoreToolsRegion({
    content: moreToolsHtml,
    id: moreToolsId,
    translate: translateFn,
  });
  const research = String(researchHtml ?? "").trim();
  if (!primary && !more && !research) return "";
  return `<div class="actions record-action-regions" data-record-action-regions="1">` +
    `${primary}${more}${research}` +
    `</div>`;
}

/**
 * Compact notice/matter/entity mount helper. Callers keep control HTML and IDs;
 * this only projects eligible research links and composes the More tools region.
 */
export function renderEligibleRecordTools({
  surface = "record",
  primaryHtml = "",
  moreToolsHtml = "",
  moreToolsId = null,
  evidencePath = null,
  evidenceClaimId = null,
  comparativeAgency = null,
  comparativeVendor = null,
  asOfSupported = null,
  asOfDay = null,
  handlers = {},
  // One disclosure carries the utilities and the research links beside the
  // primary action. A pane that cannot spare two rows of buttons above its
  // title asks for this shape; the default composition is unchanged.
  consolidated = false,
  translate: translateFn = globalThis.window?.t,
} = {}) {
  const path = clean(evidencePath);
  const research = projectResearchTools({
    surface,
    hasShareHandler: handlers.share === true,
    hasSaveSearchHandler: handlers.saveSearch === true,
    hasCollectionHandler: handlers.collection === true,
    hasExportHandler: handlers.export === true,
    hasPrintHandler: handlers.print === true,
    evidencePath: path,
    evidenceClaimId,
    asOfSupported: asOfSupported == null ? Boolean(path) : asOfSupported === true,
    asOfPath: path,
    asOfDay,
    comparativeAgency,
    comparativeVendor,
  });
  if (consolidated) {
    const body = `${String(moreToolsHtml ?? "").trim()}${renderResearchNavigation(research, { translate: translateFn })}`;
    const region = renderMoreToolsRegion({ content: body, id: moreToolsId, translate: translateFn });
    const primary = String(primaryHtml ?? "").trim();
    return primary || region
      ? `<div class="actions record-action-regions record-tools-consolidated" data-record-action-regions="1">${primary}${region}</div>`
      : "";
  }
  return renderRecordActionRegions({
    primaryHtml,
    moreToolsHtml,
    researchHtml: renderResearchNavigation(research, { translate: translateFn }),
    moreToolsId,
    translate: translateFn,
  });
}

/** Agency constellation path when identity is already resolved as matched. */
export function agencyEvidencePath(identity) {
  return identity?.matched && identity.canonical_id
    ? `/agencies/${encodeURIComponent(identity.canonical_id)}/`
    : null;
}

/**
 * Client notice action region. Uses the live page helpers already published on
 * globalThis so routing.mjs can stay under the short-context working bar.
 */
export function renderNoticeClientActionRegions(notice, link, {
  resolveAgencyIdentity,
  qrButtonHTML,
  pinBtn,
  cleanText,
  fdate,
  renderCiteRow = null,
  translate = globalThis.window?.t,
} = {}) {
  const t = typeof translate === "function" ? translate : ((key) => key);
  const title = cleanText?.(notice?.short_title) || notice?.request_id;
  const identity = notice?.agency_name && resolveAgencyIdentity
    ? resolveAgencyIdentity(notice.agency_name)
    : null;
  // The notice head is the one official City Record link on this page.
  const pin = pinBtn
    ? pinBtn(
      "notice",
      notice.request_id,
      title,
      [notice.type_of_notice_description, notice.agency_name, fdate?.(notice.start_date)].filter(Boolean).join(" · "),
    )
    : "";
  if (typeof qrButtonHTML !== "function") throw new TypeError("qrButtonHTML is required");
  const emailHref = `mailto:?subject=${encodeURIComponent(`City Record notice: ${title}`)}&body=${encodeURIComponent(`${link}\n\nVia CityScroll — NYC’s public record, linked.`)}`;
  // Copy link, Print and the spreadsheet download ride in the Cite or reproduce
  // row as quiet controls; More tools keeps the rest.
  const secondaryHtml = `<button class="act mini cite-reproduce-secondary-control" type="button" id="ncopy">${esc(t("copy_link"))}</button><button class="act mini cite-reproduce-secondary-control export-control" type="button" id="nprint">${esc(t("print_save_pdf"))}</button><button class="act mini cite-reproduce-secondary-control export-control" type="button" id="nxlsx">${esc(t("export_xlsx"))}</button>`;
  const citeRow = (typeof renderCiteRow === "function" ? renderCiteRow({ secondaryHtml, translate: t }) : "")
    || `<div class="actions cite-reproduce-secondary">${secondaryHtml}</div>`;
  return `${citeRow}${renderEligibleRecordTools({
    surface: "notice",
    evidencePath: agencyEvidencePath(identity),
    comparativeAgency: notice?.agency_name || null,
    handlers: { share: true, collection: true, export: true, print: true },
    moreToolsHtml: `${qrButtonHTML("nqr","act")}<a class="act" href="${esc(emailHref)}">${esc(t("notice_email_btn"))}</a>${pin}`,
    moreToolsId: "notice-more-tools",
    translate: t,
  })}`;
}

export function researchFamilyIds() {
  return FAMILY_ORDER.slice();
}
