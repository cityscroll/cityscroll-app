import { entityHref, parseEntityRef } from "./entity_pivot.mjs";
import { resolveProcurementBridge } from "./external_bridge.mjs";
import { moneyCardDisplay } from "./procurement_title_normalizer.mjs";
import { readableTitle } from "./readable_title.mjs";
import { resolveAgencyIdentity } from "./agency_identity.mjs";
import { contractAgencyId } from "./checkbook_agency_spellings.mjs";
import { civicInstitutionIdForPartyValue } from "./civic_institution_party_spellings.mjs";
import { meetingOriginLabel } from "./meeting_origin.mjs";
import {
  objectCardInteractionProjection,
  officialSourceLink,
  renderObjectCardCopy,
  renderObjectCardTitle,
  staticFact,
} from "./affordance_grammar.mjs";
import { scopeFromRouteHash, emptyScope } from "./scope_v0.mjs";
import {
  buildContextualSuggestions,
  renderContextualSuggestions,
} from "./contextual_suggestions.mjs";
import { normalizeEdgeSummaryRecords, renderEdgeSummaryRail, renderEntityPivotLink } from "./edge_summary.mjs";
import { renderTraversalPath, traversalFromHref } from "./traversal_path.mjs";

import { meetingCanonicalHref } from "./meeting_object_contract.mjs";
import { meetingsCardInteractionProjection } from "./meetings_card_interaction.mjs";
import { meetingProcessStage, orderMeetingsByUpcomingFirst } from "./meetings_explorer.mjs";
import {
  communityBoardMeetingEdgeAccepted,
  communityBoardMeetingEdgeFromRow,
  communityBoardMeetingRowHeld,
} from "./community_board_institution_edges.mjs";
import { communityBoardPageHref } from "./community_board_links.mjs";
import { communityBoardScopeHref } from "./community_board_scope_links.mjs";
import {
  EXAMS_SURFACE,
  PEOPLE_ORGANIZATIONS_SURFACE,
  STAFFING_SURFACE,
} from "./browse_surface_contracts.mjs";
import { rulesCardInteractionProjection } from "./rules_card_interaction.mjs";
import { formatHumanDate } from "./human_date.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";
import { landListFacts } from "./land_stage_phrase.mjs";

const BROWSE_CARD_KIND = Object.freeze({
  contracts: "bid", meetings: "meeting", rules: "rule", zoning: "land_use", property: "property", exams: "exam",
});
const BROWSE_CARD_KIND_LABEL = Object.freeze({
  contracts: "Bid", meetings: "Meeting", rules: "Rule", zoning: "Land use", property: "Property", exams: "Exam",
});
import { renderRulesSemanticLane, resolveRulesSemanticLane } from "./rules_semantic_lane.mjs";
import {
  communityBoardDisambiguation,
  communityBoardIdFromRow,
  communityBoardSearchPresentation,
  communityBoardShortLabel,
  parseCommunityBoardQuery,
  rankCommunityBoardRows,
  rowMatchesCommunityBoardQuery,
} from "./community_board_search.mjs";
import {
  renderProcurementCoverageHtml,
  renderProcurementRowCoverageHtml,
} from "./procurement_coverage_labels.mjs";
import { buildContractReportTarget, renderReportIssueAffordance } from "./report_issue.mjs";
import { renderCalendarSubscriptionAffordance } from "./calendar_subscription.mjs";
import { renderFollowDiscoveryForBrowseView } from "./follow_discovery.mjs";
import { zoningHearingRowsForScope } from "./zoning_hearing_calendar.mjs";
import { OPEN_CONTRACTS_FRESHNESS_STATES, openContractSnapshotProjection } from "./resident_snapshot_queries.mjs";
import { CONNECTIONS_QUERY_KEYS, renderMoreToolsRegion } from "./research_discovery.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import {
  RESEARCH_CONNECTIONS_SCHEMA,
  connectionGraph,
  connectionHref,
  connectionSubjects,
  connectionsFromSearch,
  followConnections,
  recurringLanguageGroups,
  renderConnectionTrace,
  renderRecurringLanguage,
} from "./research_connections.mjs";
import { inspectRelations, relationsIn, renderRelationInspection } from "./relations_inspection.mjs";

import { landProjectHref } from "./land_project_route.mjs";
export const BROWSE_FACETS = Object.freeze({
  contracts: {
    tab: "money",
    label: "Contracts",
    route: "/browse/contracts/",
    countLabel: "open opportunities",
    description: "Open solicitations by default. Recent Awards lists registered contracts, including small purchases and PASSPort-only registrations.",
    sources: "City Record · PASSPort · Checkbook NYC · MOCS plans",
    container: "list",
    dataPath: "/data/money_default_open.json",
    rowsKey: "notices",
    connectionRelation: "published_by_agency",
    // A contract names two institutions in two different fields. The default
    // relation reads the publishing agency; `named_vendor` reads the vendor
    // party instead, so "contracts this body issued" and "contracts this body
    // received" stay separate scopes over the same rows.
    partyRelations: Object.freeze({ named_vendor: "vendor_name" }),
  },
  staffing: {
    tab: STAFFING_SURFACE.navigationFamily,
    label: STAFFING_SURFACE.label,
    route: STAFFING_SURFACE.canonicalRoute,
    countLabel: "recent appointments",
    description: STAFFING_SURFACE.description,
    sources: "City Record · DCAS · Citywide Payroll",
    container: "staffing-notice-list",
    dataPath: "/data/staffing_default_hires.json",
    rowsKey: "notices",
  },
  zoning: {
    tab: "land",
    label: "Zoning",
    route: "/browse/zoning/",
    countLabel: "active projects",
    description: "Active land-use projects, hearings, recommendations, votes, and final outcomes.",
    sources: "ZAP · City Record · Council records",
    container: "llist",
    dataPath: "/data/land_default_ulurp.json",
    rowsKey: "projects",
    // The applicant field already is this facet's institution field. Declaring
    // it as a party relation adds the reviewed canonical identity alongside the
    // publisher spelling's own slug, so a profile and Browse agree on one
    // institution without dropping links that use the source spelling.
    partyRelations: Object.freeze({ applicant_agency: "primary_applicant" }),
  },
  property: {
    tab: "property",
    label: "Property",
    route: "/browse/property/",
    countLabel: "observed property records",
    description: "Property dispositions, hearings, sales, conveyances, and tax-lien context.",
    sources: "City Record · parcel data · published tax-lien lists",
    container: "propertyfeed",
    dataPath: "/data/property_domain_observations.json",
    rowsKey: "property_rows",
  },
  rules: {
    tab: "rules",
    label: "Rules",
    route: "/browse/rules/",
    countLabel: "recent rule records",
    description: "Proposed and adopted rules, comment periods, hearings, and effective dates.",
    sources: "City Record · NYC Rules",
    container: "rulesfeed",
    dataPath: "/data/rules_domain_observations.json",
    rowsKey: "rows",
  },
  meetings: {
    tab: "meetings",
    label: "Meetings",
    route: "/browse/meetings/",
    countLabel: "recent meeting records",
    description: "Public meetings and hearings, agendas, testimony details, votes, minutes, and outcomes.",
    sources: "City Record · Council Legistar",
    container: "meetingsfeed",
    dataPath: "/data/meetings_domain_observations.json",
    rowsKey: "rows",
    connectionRelation: "hosts_meeting",
  },
});

// Object-family routes remain distinct from source facets. Pages edge uses
// this closed route inventory without inheriting a runtime target.
export const BROWSE_OBJECTS = Object.freeze({
  exams: Object.freeze({
    route: EXAMS_SURFACE.canonicalRoute,
    label: EXAMS_SURFACE.label,
    description: EXAMS_SURFACE.description,
  }),
  documents: Object.freeze({
    route: "/browse/documents/",
    label: "Documents",
    description: "Search the pages of public documents, open a cited page with its source, and download the text.",
  }),
  "lobbying-awards": Object.freeze({
    route: "/browse/lobbying-awards/",
    label: "Lobbying and awards",
    description: "Organizations with City Clerk lobbying filings, City Record award notices, and City Council expense funding.",
  }),
});

// Civic-object navigation is a presentation taxonomy. The facet ids and routes
// above remain the content and URL contract for every existing Browse view.
export const BROWSE_GROUPS = Object.freeze([
  {
    id: "money",
    label: "Contracts",
    primaryFacet: "contracts",
    description: "Who is the city paying, and what is open for bids?",
    sources: "Contract awards · open solicitations",
    filters: "Filter by keyword, agency, and minimum award amount.",
    filterControls: ["kw", "agency", "minamt"],
    children: [
      { id: "contracts", facet: "contracts", label: "Contracts", linkLabel: "Browse contracts" },
      { id: "vendors", route: "/vendors/", label: "Vendors", linkLabel: "Browse vendors" },
      { id: "lobbying-awards", route: "/browse/lobbying-awards/", label: "Lobbying and awards", linkLabel: "Browse lobbying and awards" },
    ],
  },
  {
    id: "people-organizations",
    label: "People + organizations",
    primaryFacet: null,
    description: "Who serves on a board, committee, or agency, and who do they work with?",
    sources: "Community Board rosters · Council committees · agency records",
    filters: "Filter by record type, institution, and people subtype.",
    filterControls: ["people-organizations-type", "people-organizations-institution", "people-organizations-role"],
    children: [
      { id: "people-directory", route: PEOPLE_ORGANIZATIONS_SURFACE.canonicalRoute, label: "People + organizations", linkLabel: "Browse people and organizations" },
      { id: "staffing", facet: "staffing", label: "Staffing", linkLabel: "Browse appointments" },
    ],
  },
  {
    id: "land-property",
    label: "Land",
    primaryFacet: "zoning",
    description: "What is being built, rezoned, or sold on a given lot?",
    sources: "Land-use applications · property records",
    filters: "Filter by keyword, action type, review procedure, and stage.",
    filterControls: ["lkw", "lfamily", "lprocedure", "lstage"],
    children: [
      { id: "land", facet: "zoning", label: "Land", linkLabel: "Browse land" },
      { id: "property", facet: "property", label: "Property", linkLabel: "Browse property" },
    ],
  },
  {
    id: "rules-mandates",
    label: "Rules",
    primaryFacet: "rules",
    description: "Which rules and deadlines apply, and which agency enforces them?",
    sources: "Agency rules · agency mandates",
    filters: "Filter by keyword and agency.",
    filterControls: ["ruleskw"],
    children: [
      { id: "rules", facet: "rules", label: "Rules", linkLabel: "Browse rules" },
    ],
  },
  {
    id: "meetings-decisions",
    label: "Meetings",
    primaryFacet: "meetings",
    description: "What is being decided, when, and how did members vote?",
    sources: "Meeting schedules · outcomes · roll calls",
    filters: "Filter by keyword, date window, borough, and agency.",
    filterControls: ["meetingskw", "meetingswhen", "meetingsboro", "meetingsagency"],
    children: [
      { id: "meetings", facet: "meetings", label: "Meetings", linkLabel: "Browse meetings" },
      { id: "committees", route: "/browse/people/?kind=committee", label: "Committees", linkLabel: "Browse committees" },
    ],
  },
  {
    id: "exams",
    label: "Exams",
    primaryFacet: null,
    description: "Which civil-service exams are scheduled, and how do I apply?",
    sources: "DCAS exam schedules · published exam records",
    filters: "Filter by job or exam number, eligibility, interest area, and exam window.",
    filterControls: ["career-query", "career-eligibility", "career-interest-facets", "career-window-facets"],
    children: [
      { id: "exams", label: "Exams", route: EXAMS_SURFACE.canonicalRoute, linkLabel: "Browse exams" },
    ],
  },
]);

const BROWSE_SCOPE_POLICY = Object.freeze({
  contracts: {
    agencyField: "agency_name",
    entityRefFields: [
      "entity_refs_all",
      "entity_refs",
      "scope_entity_refs",
      "subject_entity_refs",
      "vendor_entity_ref",
      "project_entity_ref",
      "agency_entity_ref",
      "pin",
      "request_id",
    ],
  },
  staffing: { agencyField: "agency_name", entityRefFields: ["request_id"] },
  zoning: { agencyField: "primary_applicant", entityRefFields: ["project_id"] },
  property: {
    agencyField: "agency_name",
    entityRefFields: ["entity_refs_all", "disposition_subject_ref", "disposition_join_keys"],
  },
  rules: { agencyField: "agency_name", entityRefFields: ["request_id"] },
  meetings: { agencyField: "agency_name", entityRefFields: ["entity_refs_all", "meeting_id", "request_id", "zap_project_ids", "ulurp_keys"] },
});

const KNOWN_SCOPE_FILTER_KEYS = new Set(["facet"]);

// Edge-applied query keys for the static Browse document. Keys not listed here
// surface as liveOnlyFilters (SPA must still honor them after hydrate).
// `mode` stays live-only: the contracts document snapshot is open solicitations;
// award / all-RFP modes load a different universe after hydrate.
const EDGE_FILTERS = new Set([
  "q",
  "agency",
  "boro",
  "closing",
  "when",
  "status",
  "cd",
  "community_district",
  "council",
  "as_of",
  "process",
  // The connection trace is a document-level selection the document itself
  // answers; it is never a row filter left for the page to apply later.
  ...CONNECTIONS_QUERY_KEYS,
]);
const DOCUMENT_FILTERS = new Set(["lang", "legacy"]);

function parseDispositionRef(value) {
  const match = String(value || "").trim().match(/^disposition:[^:]+:(bbl:\d{10})$/);
  return match ? { kind: "bbl", id: match[1], ref: String(value || "").trim() } : null;
}

function normalizeAgencyIdFromRef(value) {
  const raw = String(value || "").trim();
  return raw.startsWith("id:") ? raw.slice(3) : raw;
}

/**
 * Browse also scopes by exact source subjects/keys when a lens has no public
 * entity profile for its second edge. These are not entity-profile pivots:
 * they remain opaque, exact City Record/PIN references and never become
 * links from display-name similarity.
 */
export function parseBrowseRef(value) {
  const parsed = parseEntityRef(value);
  if (parsed) return parsed;
  const ref = String(value || "").trim();
  if (!ref || /\s/.test(ref)) return null;
  const notice = ref.match(/^notice:([A-Za-z0-9][A-Za-z0-9_-]{3,39})$/);
  if (notice) return { kind: "notice", id: notice[1], ref };
  const meeting = ref.match(/^meeting:[^\s:]+:[^\s]+$/);
  if (meeting) return { kind: "meeting", id: ref.slice("meeting:".length), ref };
  const board = ref.match(/^community-board:[a-z]+(?:-[a-z]+)*-cb-\d{2}$/i);
  if (board) return { kind: "community-board", id: ref.slice("community-board:".length).toLowerCase(), ref };
  const pin = ref.match(/^pin:([A-Za-z0-9][A-Za-z0-9_-]{3,39})$/);
  if (pin) return { kind: "pin", id: pin[1], ref };
  return null;
}

function exactBrowseRef(kind, value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  return parseBrowseRef(`${kind}:${raw}`);
}

function collectEntityRefsFromCell(value) {
  if (value == null) return [];
  const cells = Array.isArray(value) ? value : [value];
  return cells.flatMap((raw) => {
    if (raw == null || raw === "") return [];
    const candidate = typeof raw === "string" ? raw : raw?.ref || raw?.entity_ref;
    if (typeof candidate !== "string") return [];
    const parsed = parseBrowseRef(candidate) || parseDispositionRef(candidate);
    if (!parsed) return [];
    if (parsed.kind === "agency") parsed.id = normalizeAgencyIdFromRef(parsed.id);
    return [parsed];
  });
}

function appendScopeRef(target, item) {
  if (!item || typeof item.kind !== "string" || item.kind.length === 0) return;
  const id = String(item.id);
  if (!id.length) return;
  const existing = target.get(item.kind);
  if (!existing) target.set(item.kind, new Map());
  const finalMap = target.get(item.kind);
  finalMap.set(id, item);
}

function scopeLabelFromRef(item) {
  if (item.kind === "agency") {
    return resolveAgencyIdentity(item.id).canonical_name;
  }
  if (item.kind === "notice") return `notice ${item.id}`;
  if (item.kind === "pin") return `PIN ${item.id}`;
  if (item.kind === "meeting") return "this meeting";
  if (item.kind === "community-board") return `Community Board ${item.id.replace(/^[a-z-]+-cb-/, "")}`;
  return `${item.kind}:${item.id}`;
}

function normalizeScopeFromSearch(facet, search) {
  const policy = BROWSE_FACETS[facet];
  if (!policy) return emptyScope("en");
  const safeSurface = policy.tab || "money";
  const searchParams = search instanceof URLSearchParams ? search : new URLSearchParams(search);
  return scopeFromRouteHash(`#${safeSurface}?${searchParams.toString()}`, { language: "en" });
}

function scopeFromFacetParams(facet, search) {
  const parsed = normalizeScopeFromSearch(facet, search);
  const refValues = Array.isArray(parsed?.facets?.values?.entity_refs_all)
    ? parsed.facets.values.entity_refs_all.filter((value) => typeof value === "string" && value.length)
    : [];
  const requestedRefs = new Map();
  const unsupportedRefs = new Set();
  const addRef = (item) => {
    if (!item || !item.kind || item.id == null) return;
    const normalizedId = item.kind === "agency" ? normalizeAgencyIdFromRef(item.id) : String(item.id);
    appendScopeRef(requestedRefs, {
      kind: item.kind,
      id: normalizedId,
      ref: item.ref,
      label: scopeLabelFromRef({ ...item, id: normalizedId }),
    });
  };

  for (const rawRef of parsed.facets?.agencies || []) {
    const resolved = resolveAgencyIdentity(rawRef);
    addRef({ kind: "agency", id: resolved.canonical_id, label: resolved.canonical_name, ref: `agency:id:${resolved.canonical_id}` });
  }

  for (const rawRef of refValues) {
    const parsedRef = parseBrowseRef(rawRef) || parseDispositionRef(rawRef);
    if (!parsedRef) {
      unsupportedRefs.add(String(rawRef));
      continue;
    }
    addRef({ ...parsedRef, ref: String(rawRef) });
  }

  const labels = [...requestedRefs.values()].flatMap((refs) => [...refs.values()].map((item) => item.label));
  return {
    parsed,
    hasScopeFacet: requestedRefs.size > 0,
    refsByKind: requestedRefs,
    refs: [...requestedRefs.values()].flatMap((kindRefs) => [...kindRefs.values()]),
    labels: [...new Set(labels)],
    unsupportedRefs: [...unsupportedRefs],
  };
}

/**
 * The institution a row names, in the capacity the scope asked about.
 *
 * With no relation, or with the facet's default relation, this reads the
 * facet's own agency field exactly as before. A declared party relation
 * instead reads the party field that relation names, and resolves it only
 * through the reviewed party spellings — so being named in a contract's vendor
 * field never resolves through display-name similarity, and never answers a
 * question about who published the record.
 */
function readAgencyIdsFromRow(row, facet, relation = "") {
  const policy = BROWSE_SCOPE_POLICY[facet];
  if (!policy || !policy.agencyField) return [];
  const partyField = BROWSE_FACETS[facet]?.partyRelations?.[String(relation || "").trim()];
  if (partyField) {
    const value = row?.[partyField];
    return [...new Set([
      civicInstitutionIdForPartyValue(partyField, value),
      resolveAgencyIdentity(value || "").canonical_id,
    ].filter(Boolean))];
  }
  const id = resolveAgencyIdentity(row?.[policy.agencyField] || row?.agency_name || row?.agency || "").canonical_id;
  return id ? [id] : [];
}

function readAgencyIdFromRow(row, facet, relation = "") {
  return readAgencyIdsFromRow(row, facet, relation)[0] || "";
}

function readRowEntityRefs(row, facet) {
  const policy = BROWSE_SCOPE_POLICY[facet];
  const fields = policy?.entityRefFields || [];
  const refs = [];
  for (const field of fields) {
    if (field === "entity_refs_all") {
      refs.push(...collectEntityRefsFromCell(row?.[field]));
      continue;
    }
    if (field === "request_id") {
      const ref = exactBrowseRef("notice", row?.[field]);
      if (ref) refs.push(ref);
      continue;
    }
    if (field === "pin") {
      const ref = exactBrowseRef("pin", row?.[field]);
      if (ref) refs.push(ref);
      continue;
    }
    if (field === "project_id") {
      const ref = exactBrowseRef("project", row?.[field]);
      if (ref) refs.push(ref);
      continue;
    }
    if (field === "zap_project_ids") {
      for (const projectId of Array.isArray(row?.[field]) ? row[field] : [row?.[field]]) {
        const ref = exactBrowseRef("project", projectId);
        if (ref) refs.push(ref);
      }
      continue;
    }
    if (field === "ulurp_keys") {
      // A ULURP application number (e.g. 260132ZMK) is itself a land-use project
      // identifier the meeting notice named — treated as a project ref alongside
      // (never in place of) an explicit ZAP project id.
      for (const ulurpKey of Array.isArray(row?.[field]) ? row[field] : [row?.[field]]) {
        const ref = exactBrowseRef("project", ulurpKey);
        if (ref) refs.push(ref);
      }
      continue;
    }
    refs.push(...collectEntityRefsFromCell(row?.[field]));
  }
  return refs;
}

function renderScopeChip(scopeState, config, scopeSearch) {
  if (!scopeState.hasScopeFacet) return "";
  const raw = new URLSearchParams(scopeSearch instanceof URLSearchParams ? scopeSearch : new URLSearchParams(scopeSearch));
  const status = scopeState.mode;
  const label = scopeState.labels.length ? scopeState.labels.join(", ") : "Scope constraints";
  const details = status === "unsupported"
    ? `This lens does not support this scope filter; showing all matched records for this view.`
    : status === "empty"
      ? ""
      : `Filtered to ${label}.`;
  const chips = scopeState.refs.map((item) => {
    const removeParams = new URLSearchParams(raw);
    const facetRaw = removeParams.get("facet");
    let removed = false;
    if (facetRaw) {
      try {
        const facet = JSON.parse(facetRaw);
        const refs = Array.isArray(facet?.entity_refs_all) ? facet.entity_refs_all : [];
        const remaining = refs.filter((ref) => String(ref) !== String(item.ref));
        if (remaining.length < refs.length) {
          removed = true;
          delete facet.result_count_receipt;
          if (remaining.length) {
            removeParams.set("facet", JSON.stringify({ ...facet, entity_refs_all: remaining }));
          } else {
            removeParams.delete("facet");
          }
        }
      } catch (_error) {
        removeParams.delete("facet");
      }
    }
    if (!removed && item.kind === "agency") removeParams.delete("agency");
    const removeHref = `${config.route}${removeParams.toString() ? `?${removeParams}` : ""}`;
    return `<a href="${esc(removeHref)}" class="x-remove-scope">${esc(item.label)} ×</a>`;
  }).join(" ");
  return `<p class="scope" data-browse-scope="${esc(status)}" role="status"><span class="lbl">Scope</span> ${chips || `<span>${esc(label)}</span>`} ${esc(details)}</p>`;
}

function esc(value) {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isoDay(value) {
  const match = String(value || "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function rowId(facet, row) {
  if (row?.civic_object?.id) return row.civic_object.id;
  if (facet === "zoning") return row.project_id || null;
  if (facet === "meetings") return row.meeting_id || row.request_id || null;
  return row.request_id || row.id || null;
}

// Contract codes and underscore-joined publisher labels are not headings.
// A code is a single token of at least eight characters that mixes letters,
// digits, and a hyphen. Known procurement initialisms stay uppercase.
const SOLICITATION_ACRONYMS = new Set([
  "SMD", "SMPD", "RFQ", "RFP", "RFPS", "RFI", "IDIQ", "JOC", "NYCHA", "PS",
  "EPIN", "PIN", "USA", "FY", "WRRF", "JISH", "HVAC", "MWBE", "M/WBE", "NYC",
]);

function solicitationCharIsAlnum(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function solicitationCharIsLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function solicitationTokenIsCode(core) {
  let hyphens = 0;
  let digit = false;
  let letter = false;
  for (let index = 0; index < core.length; index += 1) {
    const code = core.charCodeAt(index);
    if (core[index] === "-") hyphens += 1;
    else if (code >= 48 && code <= 57) digit = true;
    else if (solicitationCharIsLetter(code)) letter = true;
  }
  if (!digit || !letter || hyphens < 1) return false;
  // A short single-hyphen pin such as 27-00042R stays; a multi-part contract
  // code, or a long hyphenated code, is not a heading.
  return hyphens >= 2 || core.length >= 14;
}

function solicitationTokenEdge(token) {
  let start = 0;
  let end = token.length;
  while (start < end && !solicitationCharIsAlnum(token.charCodeAt(start))) start += 1;
  while (end > start && !solicitationCharIsAlnum(token.charCodeAt(end - 1))) end -= 1;
  return {
    prefix: token.slice(0, start),
    core: token.slice(start, end),
    suffix: token.slice(end),
    matched: start < end,
  };
}

function solicitationLettersAreAmpersandUnit(letters) {
  let partLength = 0;
  let ampersands = 0;
  for (let index = 0; index < letters.length; index += 1) {
    if (letters[index] === "&") {
      if (partLength === 0) return false;
      ampersands += 1;
      partLength = 0;
      continue;
    }
    if (!solicitationCharIsLetter(letters.charCodeAt(index))) return false;
    partLength += 1;
  }
  return ampersands >= 1 && partLength > 0;
}

function normalizeSolicitationText(value) {
  let out = "";
  let pendingSpace = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const ch = value[index];
    if (code <= 31 || code === 127 || ch === "_" || ch === " " || ch === "\t") {
      if (out) pendingSpace = true;
      continue;
    }
    if (pendingSpace) out += " ";
    out += ch;
    pendingSpace = false;
  }
  return out;
}

function tightenSolicitationSpacing(text) {
  let out = "";
  let pendingSpace = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === " ") {
      if (out) pendingSpace = true;
      continue;
    }
    if (pendingSpace && ",.;:".indexOf(ch) === -1) out += " ";
    out += ch;
    pendingSpace = false;
  }
  return out;
}

export function cleanSolicitationDisplayTitle(value) {
  const text = normalizeSolicitationText(String(value ?? ""));
  if (!text) return "";
  const kept = [];
  const possessiveMark = String.fromCharCode(39);
  for (const token of text.split(" ")) {
    const edge = solicitationTokenEdge(token);
    if (!edge.matched) {
      kept.push(token);
      continue;
    }
    if (solicitationTokenIsCode(edge.core)) continue;
    const tail = edge.core.slice(-2);
    const possessive = tail.length === 2
      && tail.charCodeAt(0) === 39
      && (tail.charCodeAt(1) === 83 || tail.charCodeAt(1) === 115);
    const letters = possessive ? edge.core.slice(0, -2) : edge.core;
    if (SOLICITATION_ACRONYMS.has(letters.toUpperCase()) || solicitationLettersAreAmpersandUnit(letters)) {
      kept.push(edge.prefix + letters.toUpperCase() + (possessive ? possessiveMark + "s" : "") + edge.suffix);
    } else {
      kept.push(token);
    }
  }
  return tightenSolicitationSpacing(kept.join(" "));
}

function rowTitle(facet, row) {
  if (row?.civic_object?.label) return row.civic_object.label;
  if (facet === "zoning") return row.project_name || row.project_id;
  // A contract card reads the published title through the same rules as the
  // hydrated list, so the static and hydrated cards carry one heading.
  if (facet === "contracts" && (row.short_title || row.raw_title)) {
    const shown = cleanSolicitationDisplayTitle(moneyCardDisplay(row).display_title);
    if (shown) return shown;
  }
  const published = row.short_title || row.title || row.label || row.request_id;
  // A rule notice published in capitals reads as a heading, not as shouting.
  return facet === "rules" ? readableTitle(published) || published : published;
}

/**
 * Visible Browse card headings must be unique within a page (heading-uniqueness
 * gate). Distinct records often share a publisher title; keep the source title
 * intact and append date, board, then a stable id fragment until the visible
 * heading text is unique among the rendered rows.
 */
export function disambiguateBrowseCardHeadings(facet, rows = []) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const byTitle = new Map();
  for (const row of list) {
    const title = String(rowTitle(facet, row) || "Untitled record").trim() || "Untitled record";
    if (!byTitle.has(title)) byTitle.set(title, []);
    byTitle.get(title).push(row);
  }
  const labels = new Map();
  const assign = (row, label) => {
    const id = rowId(facet, row) || JSON.stringify([
      row?.meeting_id,
      row?.request_id,
      row?.project_id,
      row?.event_date,
      row?.board_id,
    ]);
    labels.set(id, label);
  };
  for (const [title, peers] of byTitle) {
    if (peers.length === 1) {
      assign(peers[0], title);
      continue;
    }
    const dated = peers.map((row) => {
      const day = isoDay(rowDate(facet, row));
      return { row, label: day ? `${title} · ${day}` : title };
    });
    const byDateLabel = new Map();
    for (const item of dated) {
      if (!byDateLabel.has(item.label)) byDateLabel.set(item.label, []);
      byDateLabel.get(item.label).push(item);
    }
    for (const [dateLabel, datePeers] of byDateLabel) {
      if (datePeers.length === 1) {
        assign(datePeers[0].row, dateLabel);
        continue;
      }
      const boarded = datePeers.map(({ row }) => {
        const boardId = facet === "meetings"
          ? communityBoardMeetingEdgeFromRow(row)?.from?.replace(/^community-board:/, "")
            || row.board_id
            || communityBoardIdFromRow(row)
          : row.board_id || null;
        const board = row.board_name || communityBoardShortLabel(boardId);
        return { row, label: board ? `${dateLabel} · ${board}` : dateLabel };
      });
      const byBoardLabel = new Map();
      for (const item of boarded) {
        if (!byBoardLabel.has(item.label)) byBoardLabel.set(item.label, []);
        byBoardLabel.get(item.label).push(item);
      }
      for (const [boardLabel, boardPeers] of byBoardLabel) {
        if (boardPeers.length === 1) {
          assign(boardPeers[0].row, boardLabel);
          continue;
        }
        for (const { row } of boardPeers) {
          const id = String(rowId(facet, row) || "").replace(/^meeting:/, "");
          const shortId = id.slice(-12) || "record";
          assign(row, `${boardLabel} · ${shortId}`);
        }
      }
    }
  }
  return labels;
}

function rowAgency(facet, row) {
  if (row?.civic_object) return row.browse_agency_name || null;
  if (facet === "zoning") return row.primary_applicant || null;
  return row.agency_name || row.agency || null;
}

function rowDate(facet, row) {
  if (row?.civic_object) return row.date || null;
  if (facet === "contracts") return row.due_date || row.start_date;
  if (facet === "meetings") return row.event_date || row.start_date;
  return row.start_date || row.event_date || null;
}

/**
 * Read the most actionable typed date already present on a Browse row.
 * This is deliberately narrow: a publication/start date is not silently
 * promoted into a deadline or event, and undated rows keep their title lead.
 */
export function browseActionTime(facet, row) {
  if (!row || typeof row !== "object") return null;
  if (facet === "contracts" && isoDay(row.due_date)) {
    return { label: "Responses due", date: row.due_date };
  }
  if (facet === "meetings" && isoDay(row.event_date)) {
    const kind = String(row.type_of_notice_description || "").toLocaleLowerCase();
    return { label: kind.includes("hearing") ? "Hearing" : "Meeting", date: row.event_date };
  }
  if (facet === "property" && isoDay(row.event_date)) {
    const kind = `${row.disposition_stage || ""} ${row.type_of_notice_description || ""} ${row.short_title || ""}`.toLocaleLowerCase();
    const label = kind.includes("hearing") ? "Hearing"
      : kind.includes("sale") || kind.includes("auction") ? "Public sale"
        : "Event";
    return { label, date: row.event_date };
  }
  if (facet === "zoning" && isoDay(row.current_milestone_date)) {
    return { label: "Updated", date: row.current_milestone_date };
  }
  return null;
}

function asPlaceObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Collect structured borough labels from every place bag a lens stores.
 * Multi-value bags (meetings affected_area, property_location, money place)
 * must contribute every borough so a shareable boro= link is not a silent miss.
 */
function rowBoroughs(facet, row) {
  if (facet === "zoning") {
    return row?.borough ? [String(row.borough)] : [];
  }
  const bags = [
    asPlaceObject(row?.affected_area),
    asPlaceObject(row?.rule_location),
    asPlaceObject(row?.place),
    asPlaceObject(row?.property_location),
    asPlaceObject(row?._location),
  ].filter(Boolean);
  const out = [];
  if (row?.borough) out.push(String(row.borough));
  for (const bag of bags) {
    if (bag.borough) out.push(String(bag.borough));
    if (Array.isArray(bag.boroughs)) {
      for (const borough of bag.boroughs) {
        if (borough) out.push(String(borough));
      }
    }
  }
  return out;
}

function rowMatchesBorough(facet, row, borough) {
  if (!borough) return true;
  const target = String(borough).trim().toLocaleLowerCase();
  if (!target) return true;
  const structured = rowBoroughs(facet, row)
    .map((value) => String(value).trim().toLocaleLowerCase())
    .filter(Boolean);
  if (structured.length) {
    // Exact label match (case-insensitive). Multi-borough rows match any member.
    return structured.some((value) => value === target);
  }
  // Fallback for free-text place lines that never received a structured bag.
  return rowPlace(facet, row).toLocaleLowerCase().includes(target);
}

function rowPlace(facet, row) {
  if (facet === "zoning") {
    return [row.borough, row.community_district, row.cc_district].filter(Boolean).join(" ");
  }
  const area = asPlaceObject(row.affected_area)
    || asPlaceObject(row.rule_location)
    || asPlaceObject(row.place)
    || {};
  const propertyLoc = asPlaceObject(row.property_location) || asPlaceObject(row._location);
  const placeLoc = asPlaceObject(row.place);
  const boroughs = rowBoroughs(facet, row);
  const addressish = [
    typeof row.property_location === "string" ? row.property_location : null,
    propertyLoc?.addresses?.[0]?.label,
    placeLoc?.addresses?.[0]?.label,
    row.street_address_1,
  ];
  return [row.borough, area.borough, ...boroughs, ...addressish].filter(Boolean).join(" ");
}

function rowStatusHaystack(row) {
  return [
    row?.public_status,
    row?.project_status,
    row?.disposition_stage,
    row?.status,
    row?.type_of_notice_description,
  ]
    .filter(Boolean)
    .map((value) => String(value).toLocaleLowerCase())
    .join(" ");
}

function rowMatchesStatus(row, status) {
  if (!status) return true;
  const target = String(status).trim().toLocaleLowerCase();
  if (!target) return true;
  // Accept land-status facet ids ("project:Active" / "public:Completed") as well
  // as bare status tokens used on shareable Browse links.
  const match = target.match(/^(project|public):(.*)$/);
  if (match) {
    const field = match[1] === "project" ? "project_status" : "public_status";
    return String(row?.[field] || "").toLocaleLowerCase() === match[2];
  }
  return rowStatusHaystack(row).includes(target);
}

/**
 * Pure procurement-mode predicate for detector / SPA parity checks.
 * Not applied by buildBrowseView — mode is a live-only control because the
 * edge contracts document is an open-solicitation snapshot.
 */
export function rowMatchesProcurementMode(row, mode) {
  if (!mode) return true;
  const target = String(mode).trim().toLocaleLowerCase();
  if (!target || target === "allrfp") {
    const stages = procurementStages(row);
    if (stages.length) return stages.includes("solicitation");
    const type = String(row?.type_of_notice_description || "").toLocaleLowerCase();
    return !type || type.includes("solicitation");
  }
  if (target === "open") {
    const stages = procurementStages(row);
    if (stages.length) return stages.includes("solicitation");
    const type = String(row?.type_of_notice_description || "").toLocaleLowerCase();
    return !type || type.includes("solicitation");
  }
  if (target === "award") {
    const stages = procurementStages(row);
    if (stages.length) return stages.some((stage) => ["award", "pending", "registered", "payment", "contract"].includes(stage));
    return String(row?.type_of_notice_description || "").toLocaleLowerCase().includes("award");
  }
  if (target === "archive") {
    const stages = procurementStages(row);
    if (stages.length) return stages.some((stage) => ["solicitation", "award", "pending", "registered", "payment", "contract"].includes(stage));
    const type = String(row?.type_of_notice_description || "").toLocaleLowerCase();
    return !type || type.includes("award") || type.includes("solicitation");
  }
  return true;
}

/**
 * The record kind a browse card can truthfully name, or null. A contracts row
 * is an Open RFP only when its own stages (or notice type) say solicitation,
 * and a Registered Contract only when they say it has been registered or
 * awarded; a row that says neither is left without a kind rather than guessed.
 */
export function browseCardEntityKind(facet, row) {
  if (facet === "meetings") return "meeting";
  if (facet !== "contracts") return null;
  const stages = procurementStages(row);
  const type = String(row?.type_of_notice_description || "").toLocaleLowerCase();
  const registered = stages.some((stage) => ["award", "pending", "registered", "payment", "contract"].includes(stage));
  if (registered) return "contract";
  if (stages.includes("solicitation") || (!stages.length && type.includes("solicitation"))) return "open_rfp";
  return null;
}

function procurementStages(row) {
  const values = Array.isArray(row?.procurement_stages)
    ? row.procurement_stages : row?.primary_stage ? [row.primary_stage] : [];
  return [...new Set(values.map((value) => String(value || "").trim().toLocaleLowerCase()).filter(Boolean))];
}

function rowMatchesCommunityDistrict(row, cd) {
  if (!cd) return true;
  const target = String(cd).trim().toUpperCase();
  if (!target) return true;
  const candidates = [
    row?.community_district,
    row?._communityDistrict,
    ...(Array.isArray(row?.community_districts) ? row.community_districts : []),
    ...(Array.isArray(row?.place?.community_districts) ? row.place.community_districts : []),
    ...(Array.isArray(row?.affected_area?.community_districts) ? row.affected_area.community_districts : []),
  ]
    .filter(Boolean)
    .map((value) => String(value).trim().toUpperCase());
  if (!candidates.length) return false;
  return candidates.some((value) => value === target || value.includes(target));
}

function rowMatchesCouncilDistrict(row, council) {
  if (!council) return true;
  const target = String(council).trim().replace(/^0+/, "");
  if (!target) return true;
  const candidates = [
    row?.cc_district,
    row?.council_district,
    row?._councilDistrict,
    ...(Array.isArray(row?.council_districts) ? row.council_districts : []),
    ...(Array.isArray(row?.place?.council_districts) ? row.place.council_districts : []),
  ]
    .filter(Boolean)
    .map((value) => String(value).trim().replace(/^0+/, ""));
  if (!candidates.length) return false;
  return candidates.some((value) => value === target || value.split(/[,\s]+/).includes(target));
}

function rowHref(facet, row) {
  if (row?.civic_object?.href) return row.civic_object.href;
  if (facet === "people-list") return null;
  const id = rowId(facet, row);
  if (!id) return null;
  if (facet === "zoning") return landProjectHref(id);
  if (facet === "meetings") return meetingCanonicalHref(row.meeting_id || id);
  return `/notices/${encodeURIComponent(id)}`;
}

function groundedRulemakingId(row) {
  const record = row?._ruleStage || row;
  const subject = String(record?.rulemaking_subject_ref || record?.rulemaking_id || "").trim();
  const join = record?.rulemaking_join;
  return subject
    && join?.matched === true
    && join?.confidence === "high"
    && Number(join?.notice_count) > 1
    ? subject
    : null;
}

function corpus(row) {
  return Object.values(row || {}).flatMap((value) => {
    if (value == null) return [];
    if (typeof value === "object") return [JSON.stringify(value)];
    return [String(value)];
  }).join(" ").toLocaleLowerCase();
}

function matchesClosing(row, value, asOf) {
  if (!value) return true;
  const due = isoDay(row.due_date);
  const start = isoDay(asOf);
  if (!due || !start) return false;
  const days = Math.round((Date.parse(`${due}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86_400_000);
  if (value === "week") return days >= 0 && days <= 7;
  if (value === "month") return days >= 0 && days <= 30;
  return true;
}

function meetingDateMatchesWindow(row, value, asOf) {
  if (!value || value === "all") return true;
  const date = isoDay(row?.event_date);
  const start = isoDay(asOf);
  if (!date || !start) return !start;
  if (value === "past") return date < start;
  if (date < start) return false;
  if (value !== "week" && value !== "month" && value !== "upcoming") return true;
  const end = new Date(`${start}T00:00:00Z`);
  if (value === "week") end.setUTCDate(end.getUTCDate() + 7);
  else if (value === "month") end.setUTCDate(end.getUTCDate() + 30);
  return date <= end.toISOString().slice(0, 10);
}

function liveOnlyFilters(params, handledFilters = []) {
  const handled = new Set(handledFilters);
  const liveOnly = [];
  for (const [key] of params) {
    if (handled.has(key)) continue;
    if (KNOWN_SCOPE_FILTER_KEYS.has(key)) continue;
    if (DOCUMENT_FILTERS.has(key) || EDGE_FILTERS.has(key)) continue;
    liveOnly.push(key);
  }
  return [...new Set(liveOnly)].sort();
}

function scopeApplicability(facet, rows, scopeState) {
  const policy = BROWSE_SCOPE_POLICY[facet];
  const supported = new Set();
  if (policy?.agencyField) supported.add("agency");
  for (const row of rows) {
    for (const ref of readRowEntityRefs(row, facet)) {
      supported.add(ref.kind);
    }
  }
  const requested = new Set(scopeState.refs.map((item) => item.kind));
  const supportedRequested = [...requested].filter((kind) => supported.has(kind));
  const unsupported = [...requested].filter((kind) => !supported.has(kind));
  return {
    supportedKinds: supported,
    supportedRequestedKinds: supportedRequested,
    unsupportedKinds: unsupported,
    canApplyScope: requested.size > 0 && unsupported.length === 0,
  };
}

function scopeKeyFromKindAndRef(ref) {
  return `${ref.kind}:${ref.id}`;
}

function rowReferenceSet(row, facet, relation = "") {
  const refs = new Map();
  const rowRefs = new Map();
  for (const rowAgencyId of readAgencyIdsFromRow(row, facet, relation)) {
    appendScopeRef(rowRefs, { kind: "agency", id: normalizeAgencyIdFromRef(rowAgencyId), ref: `agency:id:${rowAgencyId}`, label: rowAgencyId });
  }
  for (const ref of readRowEntityRefs(row, facet)) {
    appendScopeRef(rowRefs, ref);
  }
  for (const [kind, byId] of rowRefs) {
    for (const [id, item] of byId) {
      refs.set(scopeKeyFromKindAndRef(item), item);
    }
  }
  return refs;
}

function rowAgencyFilterMatches(row, facet, filter) {
  if (!filter) return true;
  const raw = String(filter || "").trim();
  if (!raw) return true;
  const resolved = resolveAgencyIdentity(raw).canonical_id;
  const rowAgencyName = String(readAgencyIdFromRow(row, facet) || rowAgency(facet, row) || "").trim();
  const normalizedRowAgency = rowAgencyName.toLocaleLowerCase();
  const normalizedFilter = raw.toLocaleLowerCase();
  if (normalizedRowAgency.includes(normalizedFilter)) return true;
  if (resolved && resolveAgencyIdentity(rowAgencyName).canonical_id === resolved) return true;
  return false;
}

function rowMatchesScopeRefs(row, facet, requestedRefs, applicableKinds, relation = "") {
  if (!applicableKinds.length) return false;
  const rowRefs = rowReferenceSet(row, facet, relation);
  return requestedRefs.every((item) => (
    applicableKinds.includes(item.kind)
      && rowRefs.has(scopeKeyFromKindAndRef(item))
  ));
}

function rowMatchesConnectionRelation(facet, relation) {
  if (!relation) return true;
  const config = BROWSE_FACETS[facet] || {};
  if (config.partyRelations && Object.hasOwn(config.partyRelations, relation)) return true;
  const expected = config.connectionRelation;
  return !expected || relation === expected;
}

function suggestionEdgeLabel(item) {
  if (item.kind === "agency") {
    const identity = resolveAgencyIdentity(item.id);
    if (identity.matched) return identity.canonical_name;
    return String(identity.canonical_name || item.id).replaceAll("-", " ").replace(/\b[a-z]/g, (char) => char.toUpperCase());
  }
  if (item.kind === "project") return `project ${item.id}`;
  if (item.kind === "parcel") return `parcel ${item.id}`;
  if (item.kind === "vendor") {
    const raw = String(item.id || "").replace(/^stem:/, "");
    try { return decodeURIComponent(raw) || "this vendor"; } catch { return raw || "this vendor"; }
  }
  if (item.kind === "official") return `official ${item.id}`;
  return scopeLabelFromRef(item);
}

function browseEdgeInventory(facet, rows, currentRefs) {
  const requested = (currentRefs || []).map((ref) => {
    const parsed = parseBrowseRef(ref);
    if (!parsed) return null;
    return parsed.kind === "agency"
      ? { ...parsed, id: parsed.id.replace(/^id:/, "") }
      : parsed;
  }).filter(Boolean);
  const requestedKeys = new Set(requested.map(scopeKeyFromKindAndRef));
  const candidateByRef = new Map();
  const pairByKey = new Map();
  const baseMatches = (rows || []).filter((row) => {
    if (!requested.length) return true;
    return rowMatchesScopeRefs(row, facet, requested, requested.map((item) => item.kind));
  });

  for (const row of baseMatches) {
    const rowEdges = [...rowReferenceSet(row, facet).values()] // Source: current Browse payload's typed rowReferenceSet; no new data is fetched here.
      .filter((item) => parseBrowseRef(item.ref))
      .filter((item) => item.ref && !requestedKeys.has(scopeKeyFromKindAndRef(item)));
    for (const item of rowEdges) {
      const key = item.ref;
      const existing = candidateByRef.get(key) || {
        ref: item.ref,
        kind: item.kind,
        id: item.id,
        label: suggestionEdgeLabel(item),
        count: 0,
        pivotHref: "",
      };
      existing.count += 1;
      if (!existing.pivotHref) {
        existing.pivotHref = entityHref({ ref: item.ref, label: existing.label, confidence: "strong" }) || "";
      }
      candidateByRef.set(key, existing);
    }
    for (let left = 0; left < rowEdges.length; left += 1) {
      for (let right = left + 1; right < rowEdges.length; right += 1) {
        const pair = [rowEdges[left], rowEdges[right]].sort((a, b) => a.ref.localeCompare(b.ref));
        const key = pair.map((item) => item.ref).join("|");
        const existing = pairByKey.get(key) || {
          refs: pair.map((item) => item.ref),
          labels: pair.map(suggestionEdgeLabel),
          count: 0,
        };
        existing.count += 1;
        pairByKey.set(key, existing);
      }
    }
  }
  return {
    edgeInventory: [...candidateByRef.values()],
    edgePairs: [...pairByKey.values()],
  };
}

export { browseEdgeInventory };

/**
 * Documented connections for a Browse scope. `source` is the already-materialized
 * set of reviewed links the caller hands in; this never fetches one. With no
 * source the result is null and the view renders nothing for it. A scoped record
 * with a reviewed link gets an entrance, and a selected record gets its trace
 * with a way back to the scope the reader started from.
 */
export function browseConnections(route, search, refs = [], source = null) {
  if (!source || typeof source !== "object" || !route) return null;
  const graph = source.schema === RESEARCH_CONNECTIONS_SCHEMA ? source : connectionGraph(source);
  const params = new URLSearchParams(search);
  const selection = connectionsFromSearch(params);
  for (const key of CONNECTIONS_QUERY_KEYS) params.delete(key);
  const scopeHref = `${route}${params.size ? `?${params}` : ""}`;
  const returnHref = selection.return_to || scopeHref;
  const subjects = new Map(connectionSubjects(graph).map((subject) => [subject.ref, subject]));
  const entrances = (refs || [])
    .map((item) => subjects.get(String(item?.ref || "")))
    .filter(Boolean)
    .map((subject) => ({
      ...subject,
      href: connectionHref(scopeHref, { from: subject.ref, return_to: scopeHref }),
    }))
    .filter((entrance) => entrance.href);
  const trace = selection.from && !selection.invalid.length
    ? followConnections(graph, selection)
    : null;
  if (!entrances.length && !trace) return null;
  const reached = new Set(trace?.state === "followed"
    ? [trace.origin.ref, ...trace.groups.flatMap((group) => group.listed.map((entry) => entry.record.ref))]
    : []);
  const wording = recurringLanguageGroups(
    (Array.isArray(source.wording) ? source.wording : []).filter((item) => reached.has(item?.ref)),
  );
  return { entrances, trace, wording, scopeHref, returnHref };
}

function renderBrowseConnections(connections) {
  if (!connections) return "";
  const entrances = renderMoreToolsRegion({
    id: "browse-more-tools",
    content: connections.entrances.map((entrance) => (
      `<a class="act research-tool-link" data-research-tool="connections" href="${esc(entrance.href)}">`
      + `Follow documented connections for ${esc(entrance.label)} (${entrance.in + entrance.out})</a>`
    )).join(""),
  });
  const follow = (ref) => connectionHref(connections.scopeHref, { from: ref, return_to: connections.returnHref });
  const trace = connections.trace
    ? `<div id="research-connections" class="browse-research-connections">`
      + renderConnectionTrace(connections.trace, { hrefFor: follow, return_href: connections.returnHref })
      + renderRecurringLanguage(connections.wording, { hrefFor: follow })
      + `</div>`
    : "";
  return `${entrances}${trace}`;
}

/**
 * Documented relations whose cited evidence came with the payload as its
 * research extension (tools/build_relations_reads.mjs). A record in the scope
 * or on the page gets an entrance; the selected record gets the comparison,
 * under the same query, direction and return address as the connections above.
 * With no verified evidence the result is null and nothing is rendered.
 */
export function browseRelations(facet, search, refs = [], rows = [], research = null) {
  const relations = relationsIn(research);
  if (!relations.length) return null;
  const params = new URLSearchParams(search);
  const selection = connectionsFromSearch(params);
  CONNECTIONS_QUERY_KEYS.forEach((key) => params.delete(key));
  const { route } = BROWSE_FACETS[facet];
  const scopeHref = `${route}${params.size ? `?${params}` : ""}`;
  const labels = new Map(rows.map((row) => [String(rowId(facet, row)), rowTitle(facet, row)]));
  const scoped = new Set(refs.map((item) => item.ref));
  const named = new Map(relations
    .filter((relation) => labels.has(relation.id) || scoped.has(relation.ref))
    .map((relation) => [relation.ref, relation.id]));
  const asked = selection.from && !selection.invalid.length && !selection.kind;
  const inspection = asked ? inspectRelations(research, selection) : null;
  const entrances = [...named].filter(([ref]) => ref !== selection.from).map(([ref, id]) => ({
    ref,
    label: labels.get(id) || id,
    href: connectionHref(scopeHref, { from: ref, return_to: scopeHref }),
  })).filter((entrance) => entrance.href);
  if (!entrances.length && !inspection) return null;
  return { entrances, inspection, labels, scopeHref, returnHref: selection.return_to || scopeHref };
}

function renderBrowseRelations(relations, { anchored = false } = {}) {
  if (!relations) return "";
  const { inspection, labels, scopeHref, returnHref } = relations;
  const entrances = renderMoreToolsRegion({
    id: "browse-relation-tools",
    content: relations.entrances.map((entrance) => (
      `<a class="act research-tool-link" data-research-tool="relations" href="${esc(entrance.href)}">`
      + `<span data-i18n="relation_entrance">Compare the sources for</span> <bdi lang="en">${esc(entrance.label)}</bdi></a>`
    )).join(""),
  });
  const hrefFor = (ref, direction) => connectionHref(scopeHref, { from: ref, direction, return_to: returnHref });
  const shown = inspection
    ? `<div${anchored ? "" : ' id="research-connections"'} class="browse-relations-inspection">`
      + `${renderRelationInspection(inspection, { hrefFor, labels, return_href: returnHref })}</div>`
    : "";
  return `${entrances}${shown}`;
}

/** A selected record whose relations are shown is not also reported as having no link. */
function connectionsBesideRelations(connections, relations) {
  if (!relations?.inspection || connections?.trace?.state === "followed") return connections;
  return connections && { ...connections, trace: null };
}

/** Adapt Browse's bounded, already-materialized intersections to the shared rail. */
export function buildBrowseEdgeSummary(view) {
  const refs = view?.scope?.refs || [];
  const source = refs[0] || null;
  const inventory = Array.isArray(view?.edgeInventory) ? view.edgeInventory : [];
  const scopeHref = view?.facet && view?.scopeSearch
    ? `/browse/${view.facet}/?${view.scopeSearch}`
    : null;
  return normalizeEdgeSummaryRecords(inventory.map((edge) => ({
    source_kind: source?.kind || "browse",
    source_id: source?.ref || null,
    edge_type: `browse_related_${edge.kind || "record"}`,
    label: `${edge.label || "Related records"} related to this ${view.facet || "browse"} scope`,
    target_kind: edge.kind || "record",
    target_id: edge.id || null,
    target_name: edge.label || null,
    count: edge.count,
    object_href: edge.pivotHref || null,
    scope_href: scopeHref,
    scope: { facet: view.facet || null, search: view.scopeSearch || null },
    as_of: view.asOf || null,
  })));
}

export function buildBrowseView(facet, payload = {}, params = new URLSearchParams(), options = {}) {
  // Object-family and concept sections may adapt their typed rows into this
  // established view without registering another top-level source facet.
  const config = options.config || BROWSE_FACETS[facet];
  if (!config) return null;
  const search = params instanceof URLSearchParams ? params : new URLSearchParams(params);
  const query = String(search.get("q") || "").trim().toLocaleLowerCase();
  const communityBoardQuery = parseCommunityBoardQuery(query);
  const agency = String(search.get("agency") || "").trim().toLocaleLowerCase();
  const borough = String(search.get("boro") || "").trim();
  const status = String(search.get("status") || "").trim();
  const communityDistrict = String(search.get("cd") || search.get("community_district") || "").trim();
  const councilDistrict = String(search.get("council") || "").trim();
  const asOf = options.asOf || payload.open_as_of || payload.generated_at || payload.retrieved_at || null;
  const requestedAsOf = isoDay(search.get("as_of"));
  const meetingWhen = facet === "meetings" ? String(search.get("when") || "") : "";
  const meetingDay = facet === "meetings" ? isoDay(search.get("day")) : null;
  const meetingProcess = facet === "meetings" ? String(search.get("process") || "") : "";
  // The open-contract projection is the single source of "is this notice
  // still open" for the build-rendered document; browse_view never
  // re-derives that predicate. Its clock is caller-supplied (never omit),
  // so a call that does not pass one (existing tests, other facets) keeps
  // the prior unfiltered-by-due-date rows rather than guessing a day.
  const contractsProjection = facet === "contracts" && !Array.isArray(options.rows) && options.clock != null
    ? openContractSnapshotProjection(payload, { clock: options.clock })
    : null;
  const sourceRows = contractsProjection
    ? contractsProjection.rows
    : Array.isArray(options.rows)
      ? options.rows
      : Array.isArray(payload[config.rowsKey]) ? payload[config.rowsKey] : [];
  // The publication gate lives on the carried hosts_meeting edge. A held
  // meeting, including date_mismatch, stays in the index and is absent here.
  const admittedSourceRows = facet === "meetings"
    ? sourceRows.filter((row) => !communityBoardMeetingRowHeld(row))
    : sourceRows;
  // The Meetings read model is newest-first, which would open the list on the
  // furthest-dated recurring occurrence; the document opens on what is next.
  const baseRows = facet === "meetings" ? orderMeetingsByUpcomingFirst(admittedSourceRows, isoDay(asOf)) : admittedSourceRows;
  const futureAction = facet === "zoning" ? String(search.get("future") || "") : "";
  const hearingMode = futureAction === "hearing";
  const hearingRows = hearingMode
    ? zoningHearingRowsForScope(options.hearingRows || payload.hearings, baseRows, {
      boro: search.get("boro"),
      communityDistrict: search.get("cd") || search.get("community_district"),
      councilDistrict: search.get("council"),
    }, { today: isoDay(asOf) || undefined })
    : [];
  const rows = hearingMode
    ? hearingRows.map((hearing) => ({
      ...hearing,
      current_milestone: hearing.milestone_title || "Public hearing",
      current_milestone_date: hearing.hearing_date || hearing.hearing_at || null,
      project_status: hearing.project_status || "Active",
    }))
    : baseRows;
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : 40;
  const scopeState = scopeFromFacetParams(facet, search);
  const connectionRelation = String(scopeState.parsed?.facets?.values?.connection_relation || "").trim();
  const applicability = scopeApplicability(facet, rows, scopeState);
  const ambiguousBoardSearch = facet === "meetings" && communityBoardQuery?.ambiguous;
  const selectedBoardId = ambiguousBoardSearch
    ? scopeState.refs.find((item) => item.kind === "community-board")?.id || null
    : null;
  const matchedBase = rows.filter((row) => {
    const text = corpus(row);
    if (communityBoardQuery ? !rowMatchesCommunityBoardQuery(row, communityBoardQuery) : query && !text.includes(query)) return false;
    if (agency && !rowAgencyFilterMatches(row, facet, agency)) return false;
    if (!ambiguousBoardSearch && borough && !rowMatchesBorough(facet, row, borough)) return false;
    if (status && !rowMatchesStatus(row, status)) return false;
    if (!ambiguousBoardSearch && communityDistrict && !rowMatchesCommunityDistrict(row, communityDistrict)) return false;
    if (!ambiguousBoardSearch && councilDistrict && !rowMatchesCouncilDistrict(row, councilDistrict)) return false;
    if (facet === "contracts" && !matchesClosing(row, search.get("closing"), asOf)) return false;
    if (facet === "meetings" && meetingDay && isoDay(row.event_date) !== meetingDay) return false;
    if (facet === "meetings" && !meetingDateMatchesWindow(row, meetingWhen, asOf)) return false;
    if (facet === "meetings" && meetingProcess
      && meetingProcessStage(row, { now: isoDay(asOf) }) !== meetingProcess) return false;
    if (!rowMatchesConnectionRelation(facet, connectionRelation)) return false;
    return true;
  });
  const effectiveScopeRefs = ambiguousBoardSearch
    ? scopeState.refs.filter((item) => item.kind !== "community-board")
    : scopeState.refs;
  const effectiveScopeKinds = ambiguousBoardSearch
    ? applicability.supportedRequestedKinds.filter((kind) => kind !== "community-board")
    : applicability.supportedRequestedKinds;
  const matched = scopeState.hasScopeFacet && applicability.canApplyScope
    ? effectiveScopeRefs.length
      ? matchedBase.filter((row) => rowMatchesScopeRefs(row, facet, effectiveScopeRefs, effectiveScopeKinds, connectionRelation))
      : matchedBase
    : matchedBase;
  const semanticLane = facet === "rules" && options.semanticArtifact
    ? resolveRulesSemanticLane(options.semanticArtifact, {
      query,
      agency,
      process: search.get("process"),
      geography: borough,
      date_from: search.get("date_from") || search.get("from"),
      date_to: search.get("date_to") || search.get("to"),
      lexical_request_ids: matched.map((row) => rowId(facet, row)).filter(Boolean),
    })
    : null;
  const boardRanking = ambiguousBoardSearch
    ? rankCommunityBoardRows(matched, {
      query: communityBoardQuery,
      context: { borough, communityDistrict, source: "route" },
      selectedBodyId: selectedBoardId,
      today: isoDay(asOf) || undefined,
    })
    : null;
  const rankedRows = boardRanking?.rows || matched;
  const visibleRows = rankedRows.slice(0, limit);
  const visibleBoardRanking = ambiguousBoardSearch
    ? rankCommunityBoardRows(visibleRows, {
      query: communityBoardQuery,
      context: { borough, communityDistrict, source: "route" },
      selectedBodyId: selectedBoardId,
      today: isoDay(asOf) || undefined,
    })
    : null;
  const requestedKinds = new Set(scopeState.refs.map((item) => item.kind));
  const supportedRequestedKinds = [...requestedKinds].filter((kind) => applicability.supportedKinds.has(kind));
  const unsupportedKinds = [...requestedKinds].filter((kind) => !applicability.supportedKinds.has(kind));
  const mode = !scopeState.hasScopeFacet ? "none"
    : !applicability.canApplyScope ? "unsupported"
      : matched.length === 0 ? "empty"
        : "applied";
  let emptyReason = "";
  if (mode === "empty") {
    emptyReason = "";
  } else if (mode === "unsupported") {
    emptyReason = `This lens does not support this scope filter; showing all matched records for this view.`;
  }
  const scopeSummary = {
    hasScopeFacet: scopeState.hasScopeFacet,
    labels: scopeState.labels,
    refs: scopeState.refs,
    unsupportedRefs: scopeState.unsupportedRefs,
    canApply: applicability.canApplyScope,
    supportedKinds: supportedRequestedKinds,
    unsupportedKinds,
    mode,
    emptyReason,
    preFilterTotal: matchedBase.length,
  };
  // Meetings have a large unscoped notice set and no source edge to intersect.
  // Building an inventory anyway turns every notice into a related-record rail
  // item and bloats first paint; scoped views and other lenses keep their
  // existing exact-intersection behavior.
  const edgeInventory = (facet === "meetings" && !scopeState.hasScopeFacet)
    || (scopeState.hasScopeFacet && !applicability.canApplyScope)
    ? { edgeInventory: [], edgePairs: [] }
    : browseEdgeInventory(facet, matchedBase, scopeState.refs.map((item) => item.ref));
  const contextualSuggestions = buildContextualSuggestions({
    scope: scopeState.parsed,
    surface: config.tab,
    route: config.route,
    search,
    resultCount: matched.length,
    ...edgeInventory,
  });
  const relations = browseRelations(facet, search, scopeState.refs, visibleRows, payload.research);
  return {
    facet,
    config,
    total: matched.length,
    scope: scopeSummary,
    scopeObject: scopeState.parsed,
    calendarRows: hearingMode ? matched.map((row) => row._hearing || row) : matched,
    preScopeTotal: matchedBase.length,
    rows: visibleRows,
    asOf: isoDay(asOf),
    requestedAsOf,
    asOfMismatch: Boolean(requestedAsOf && isoDay(asOf) && requestedAsOf !== isoDay(asOf)),
    scopeSearch: search.toString(),
    liveOnlyFilters: liveOnlyFilters(search, options.handledFilters),
    hasQuery: [...search].some(([key]) => !DOCUMENT_FILTERS.has(key)),
    contextualSuggestions,
    communityBoardQuery,
    communityBoardDisambiguation: communityBoardDisambiguation(communityBoardQuery),
    communityBoardPresentation: boardRanking,
    communityBoardGroups: visibleBoardRanking?.groups || [],
    edgeInventory: edgeInventory.edgeInventory,
    edgePairs: edgeInventory.edgePairs,
    connections: connectionsBesideRelations(
      browseConnections(config.route, search, scopeState.refs, options.connections ?? payload.connections ?? null),
      relations,
    ),
    relations,
    // A query receipt for this exact population, when the caller holds one
    // (site/research_replay.mjs). Without it the list offers no download.
    queryReceipt: options.queryReceipt || null,
    retrievedAt: payload.generated_at || payload.retrieved_at || null,
    semanticLane,
    procurementCoverage: facet === "contracts" ? payload.procurement_coverage || null : null,
    contractsFreshness: contractsProjection ? {
      sourceVintage: contractsProjection.sourceVintage,
      freshnessState: contractsProjection.freshnessState,
      emptyStateEligible: contractsProjection.emptyStateEligible,
      snapshotNoticeCount: Array.isArray(payload.notices) ? payload.notices.length : null,
      stillOpenInSnapshot: contractsProjection.rows.length,
      sourceName: "City Record default open list",
    } : null,
  };
}

export function buildBrowseLanding(payloads = {}, options = {}) {
  const metrics = options.groupMetrics && typeof options.groupMetrics === "object"
    ? options.groupMetrics
    : {};
  const cards = BROWSE_GROUPS.map((group) => {
    const children = group.children.map((child) => {
      const config = child.facet ? BROWSE_FACETS[child.facet] : null;
      const payload = child.facet ? payloads[child.facet] || {} : {};
      const view = config ? buildBrowseView(child.facet, payload) : null;
      return {
        ...child,
        route: child.route || config?.route || null,
        count: view?.total ?? null,
        asOf: view?.asOf || null,
      };
    });
    const primary = children.find((child) => child.facet === group.primaryFacet) || null;
    const metric = metrics[group.id] && typeof metrics[group.id] === "object" ? metrics[group.id] : {};
    const metricCount = typeof metric.count === "number" && Number.isFinite(metric.count) ? metric.count : null;
    return {
      ...group,
      facet: primary?.facet || group.id,
      count: primary?.count ?? metricCount,
      countLabel: primary?.facet ? BROWSE_FACETS[primary.facet].countLabel : metric.countLabel || null,
      asOf: primary?.asOf || null,
      facts: Array.isArray(metric.facts) ? metric.facts : null,
      children,
    };
  });
  const dated = cards.map((card) => card.asOf).filter(Boolean).sort();
  return {
    cards,
    oldestSnapshot: dated[0] || null,
    newestSnapshot: dated.at(-1) || null,
  };
}

// The collection a family opens: its primary facet's route, else the first
// child with a route of its own.
export function browseGroupEntryRoute(group) {
  const children = (group?.children || []).map((child) => ({
    ...child,
    route: child.route || (child.facet ? BROWSE_FACETS[child.facet]?.route : null) || null,
  }));
  const primary = children.find((child) => child.facet && child.facet === group.primaryFacet)
    || children.find((child) => child.route);
  return primary?.route || null;
}

// A top-level object is useful only when its primary content has a positive,
// known count. Unknown and empty counts stay hidden until the content is ready.
export function browseObjectIsReady(card) {
  return typeof card?.count === "number" && Number.isFinite(card.count) && card.count > 0;
}

const MONTH_DAY_LABELS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
// Grey chips that only restate the card (or a sibling already named by it).
const REDUNDANT_SOURCE_PILLS = new Set(["agency records", "property records", "agency rules"]);
const STALE_COLLECTION_DAYS = 3;

function sourcePillRepeatsCard(part, card) {
  const pill = String(part || "").trim().toLowerCase();
  const label = String(card?.label || "").trim().toLowerCase();
  if (!pill) return true;
  if (REDUNDANT_SOURCE_PILLS.has(pill)) return true;
  if (!label) return false;
  return pill === label || pill === `${label} records` || pill === `${label} rules`;
}

function browseSourceTrail(sources, card) {
  const parts = String(sources || "").split(" · ").map((part) => part.trim()).filter((part) => part && !sourcePillRepeatsCard(part, card));
  if (!parts.length) return "";
  const pills = parts
    .map((part) => `<span class="browse-source-pill">${esc(part)}</span>`)
    .join("");
  return `<p class="browse-source-trail" data-browse-source-trail>${pills}</p>`;
}

function calendarDaySpan(earlier, later) {
  const start = Date.parse(`${earlier}T00:00:00Z`);
  const end = Date.parse(`${later}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86400000);
}

function monthDayLabel(value) {
  const day = isoDay(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || "");
  if (!match) return "";
  const month = MONTH_DAY_LABELS[Number(match[2]) - 1];
  if (!month) return "";
  return `${month} ${Number(match[3])}`;
}

function browseCardDateHtml(asOf, referenceDay) {
  const day = isoDay(asOf);
  const label = monthDayLabel(day);
  if (!label) return "";
  const age = referenceDay ? calendarDaySpan(day, referenceDay) : 0;
  const stale = age != null && age > STALE_COLLECTION_DAYS;
  if (stale) {
    return `<p class="browse-source-asof" style="margin:0 0 5px"><time class="browse-card-date browse-card-date-stale" datetime="${esc(day)}" data-browse-stale="true" style="display:inline-block;padding:1px 7px;border-radius:999px;background:#f6e2b3;color:#6a4b12;font-weight:700">${esc(label)}</time></p>`;
  }
  return `<p class="browse-source-asof" style="margin:0 0 5px"><time class="browse-card-date" datetime="${esc(day)}" style="color:var(--muted);font-weight:500">${esc(label)}</time></p>`;
}

function browseLandingAction(child) {
  if (!child?.route) {
    return `<span class="browse-child-pill" data-browse-child="${esc(child?.id || "")}">${esc(child?.label || "")}</span>`;
  }
  const label = child.linkLabel || `Browse ${String(child.label || "").toLowerCase()}`;
  return `<a class="browse-source-action" href="${esc(child.route)}">${esc(label)}</a>`;
}

function browseFreshnessFooter(landing) {
  const oldest = landing?.oldestSnapshot || "";
  const newest = landing?.newestSnapshot || "";
  let vintage = "";
  if (oldest && newest && oldest !== newest) {
    vintage = `<p>Updated dates on this page run from ${esc(oldest)} through ${esc(newest)}.</p>`;
  } else if (newest || oldest) {
    vintage = `<p>Newest updated date on this page: ${esc(newest || oldest)}.</p>`;
  }
  return `<footer class="browse-source-ledger" data-browse-freshness>
    ${vintage}
    <p><a href="/guide/reference/sources-and-coverage/">See where these records come from</a></p>
    <p><a href="/leads/questions/">See questions you can check against the record</a></p>
  </footer>`;
}

export function renderBrowseLanding(landing, options = {}) {
  // Static documents have no live clock. Freshness is measured against an
  // injected day when the caller has one, otherwise the newest snapshot on
  // the page, so a rebuild does not change with the wall clock.
  const referenceDay = isoDay(options.today || options.asOf) || landing?.newestSnapshot || "";
  const cards = (landing?.cards || []).filter(browseObjectIsReady).map((card) => {
    const facts = Array.isArray(card.facts) && card.facts.length
      ? card.facts
      : card.count == null
        ? []
        : [{ value: card.count, label: card.countLabel }];
    const primary = facts
      .filter((fact) => fact && fact.value != null && fact.label)
      .map((fact) => `${Number(fact.value).toLocaleString("en-US")} ${fact.label}${fact.asOf ? ` as of ${esc(fact.asOf)}` : ""}`)
      .join(" · ");
    const childLinks = (card.children || []).map((child) => browseLandingAction(child)).join("");
    const dateHtml = browseCardDateHtml(card.asOf, referenceDay);
    return `<article class="browse-source-card" id="source-${esc(card.facet)}" style="display:flex;flex-direction:column;height:100%">
      ${primary ? `<p class="browse-source-count">${esc(primary)}</p>` : ""}
      <h3>${esc(card.label)}</h3>
      <p class="browse-source-description">${esc(card.description)}</p>
      ${browseSourceTrail(card.sources, card)}
      ${card.filters ? `<p class="browse-source-filters" data-browse-family-filters="${esc(card.id)}">${esc(card.filters)}</p>` : ""}
      <div class="browse-source-foot" style="margin-top:auto">
        ${dateHtml}
        <div class="browse-source-actions">${childLinks}</div>
      </div>
    </article>`;
  }).join("");
  const cardGrid = cards ? `<div class="browse-source-grid">${cards}</div>` : "";
  // One directory: each ready record family appears once, with its measured
  // count and the source names already carried on the family.
  const familySection = cardGrid
    ? `<section class="browse-families" data-browse-families aria-labelledby="browse-families-heading">
      <h2 id="browse-families-heading" class="browse-families-heading">Record types</h2>
      ${cardGrid}
    </section>`
    : "";
  const bridge = resolveProcurementBridge(options);
  const bridgeHtml = bridge?.browseBannerText
    ? `\n      <p class="browse-product-bridge"><a href="${esc(bridge.basePath)}">${esc(bridge.browseBannerText)}</a></p>`
    : `\n      <span data-external-bridge-slot="browse-banner"></span>`;
  return `<div class="browse-landing" data-build-rendered="browse-landing">
    <header class="browse-landing-head">
      <p class="now-kicker">Browse</p>
      <h2>Browse NYC public records</h2>
      <p>Choose a type of record, then search or filter that collection.</p>${bridgeHtml}
    </header>
    <form class="browse-landing-search walk-entry-form" method="get" action="/search/" data-walk-search-form data-walk-record-search="true">
      <label for="walk-entry-query">What are you looking for?</label>
      <div class="walk-entry-form-row"><input id="walk-entry-query" name="q" type="search" value="" maxlength="240" autocomplete="off"><button type="submit">Search records</button></div>
    </form>
    ${familySection}
    ${browseFreshnessFooter(landing)}
  </div>`;
}

function renderedDate(value) {
  const day = isoDay(value);
  if (!day) return "";
  return `<time datetime="${esc(day)}">${esc(formatHumanDate(day) || day)}</time>`;
}

function contractsMode(view) {
  return String(new URLSearchParams(view?.scopeSearch || "").get("mode") || "open").toLowerCase();
}

function peopleOrganizationInstitutionMarkup(row, title) {
  if (!row?.institution_label) return "";
  const institutionRef = String(row.institution_ref || "").trim();
  const institutionHref = String(row.institution_href || "").trim();
  const institution = institutionRef && institutionHref
    ? renderEntityPivotLink({
      relation_label: "institution",
      target_kind: institutionRef.split(":", 1)[0] || "organization",
      target_id: institutionRef.replace(/^[^:]+:/, ""),
      target_name: row.institution_label,
      canonical_href: institutionHref,
      source: { kind: "people-organization", id: row.id || null, name: title, canonical_href: row.href || null },
    }, { className: "browse-people-institution-link", escape: esc, showKind: true })
    : `<span class="browse-people-institution-label">${esc(row.institution_label)}</span>`;
  return `<span class="browse-people-institution" data-people-institution="${esc(row.institution || "")}">${institution}${row.institution_context ? ` · ${esc(row.institution_context)}` : ""}</span>`;
}

export function contractsDiscoveryHtml(view) {
  if (view?.facet !== "contracts") return "";
  if (contractsMode(view) === "award") {
    return `<p class="browse-contracts-discovery">Recent Awards lists registered contracts, including small purchases and PASSPort-only registrations. Open RFPs is the solicitation list.</p>`;
  }
  return `<p class="browse-contracts-discovery">This list is open solicitations. <a href="/browse/contracts/?mode=award">Recent Awards</a> lists registered contracts, including small purchases and PASSPort-only registrations.</p>`;
}

// A stale or unavailable snapshot never resolves to the ordinary "nothing
// found" reading: the resident is told the source is out of date instead,
// and any future-dated rows still rendered above this notice are qualified
// by it rather than presented as a confirmed complete set.
export function contractsFreshnessNoticeHtml(view) {
  const freshness = view?.contractsFreshness;
  if (view?.facet !== "contracts" || !freshness) return "";
  if (freshness.freshnessState !== OPEN_CONTRACTS_FRESHNESS_STATES.STALE
    && freshness.freshnessState !== OPEN_CONTRACTS_FRESHNESS_STATES.UNAVAILABLE) return "";
  const dateLabel = isoDay(freshness.sourceVintage);
  const stillOpen = Number.isInteger(freshness.stillOpenInSnapshot) ? freshness.stillOpenInSnapshot : null;
  const snapshotCount = Number.isInteger(freshness.snapshotNoticeCount) ? freshness.snapshotNoticeCount : null;
  const sourceName = freshness.sourceName || "City Record default open list";
  const remainder = stillOpen == null
    ? ""
    : ` ${stillOpen} ${stillOpen === 1 ? "solicitation is" : "solicitations are"} still before ${stillOpen === 1 ? "its" : "their"} deadline in that list${snapshotCount != null ? ` of ${snapshotCount}` : ""}.`;
  return `<p class="note warn browse-contracts-freshness" role="status" data-contracts-freshness="${esc(freshness.freshnessState)}" data-contracts-source="city-record-default-open"${snapshotCount != null ? ` data-contracts-snapshot-count="${snapshotCount}"` : ""}${stillOpen != null ? ` data-contracts-still-open="${stillOpen}"` : ""}>This list is the ${esc(sourceName)}${dateLabel ? `, last updated ${esc(dateLabel)}` : ""}. It is a bounded extract, not a live citywide count of notices currently posted.${remainder} Notices published after that extract, and notices left out of the extract, are not included.</p>`;
}

export function renderBrowseView(view) {
  if (!view) return "";
  const requestedMode = contractsMode(view);
  const disclosure = view.liveOnlyFilters.length
    ? requestedMode === "award" && view.liveOnlyFilters.includes("mode")
      ? `<p class="note warn browse-filter-disclosure" role="status">Loading Recent Awards — registered contracts, including small purchases and PASSPort-only registrations.</p>`
      : `<p class="note warn browse-filter-disclosure" role="status" aria-label="Loading requested filters"><span class="loading" aria-hidden="true"></span></p>`
    : "";
  const scopeChip = renderScopeChip(view.scope, view.config, view.scopeSearch);
  const calendarSubscription = renderCalendarSubscriptionAffordance(view, { escape: esc });
  const followDiscovery = renderFollowDiscoveryForBrowseView(view, {
    calendarAlreadyRendered: Boolean(calendarSubscription),
  });
  const contextualSuggestions = renderContextualSuggestions(view.contextualSuggestions);
  const edgeRail = renderEdgeSummaryRail(buildBrowseEdgeSummary(view), {
    heading: "Related records",
    id: "browse-edge-summary-heading",
    className: "browse-edge-summary",
  });
  const boardSearch = view.communityBoardQuery;
  const boardPresentation = view.communityBoardPresentation
    || communityBoardSearchPresentation(boardSearch);
  const boardChoices = (boardPresentation.choices || []).map((board) => {
    const scopedHash = communityBoardScopeHref("meetings", board.bodyId, `#meetings${view.scopeSearch ? `?${view.scopeSearch}` : ""}`);
    const queryAt = scopedHash.indexOf("?");
    const href = `/browse/meetings/${queryAt >= 0 ? `?${scopedHash.slice(queryAt + 1)}` : ""}`;
    const current = board.preferred ? ` aria-current="true"` : "";
    return `<li><a href="${esc(href)}"${current}>${esc(board.shortLabel || board.label)}</a></li>`;
  }).join("");
  const boardDisambiguation = boardSearch?.ambiguous
    ? `<section class="browse-board-disambiguation" data-community-board-disambiguation aria-labelledby="browse-board-disambiguation-heading">
        <h2 id="browse-board-disambiguation-heading">${boardPresentation.defaultLabel ? `Showing ${esc(boardPresentation.defaultLabel)} first` : `Which CB${esc(boardSearch.number)}?`}</h2>
        <p>${boardPresentation.defaultLabel ? (boardPresentation.defaultSource === "user_choice" ? "Based on your choice. All five borough boards remain visible." : "Based on your current place context. All five borough boards remain visible.") : "All five borough boards stay visible. Choose which one appears first."}</p>
        ${boardPresentation.defaultLabel ? `<details><summary>Choose another CB${esc(boardSearch.number)}</summary><ul>${boardChoices}</ul></details>` : `<ul>${boardChoices}</ul>`}
      </section>`
    : "";
  const boardInstitutionPivot = view.facet === "meetings"
    ? `<p class="browse-meetings-board-pivot"><a href="/browse/people/#community-boards">Browse community boards as institutions</a></p>`
    : "";
  const browseRoute = `${view.config.route}${view.scopeSearch ? `?${view.scopeSearch}` : ""}`;
  const traversal = renderTraversalPath(traversalFromHref(browseRoute), { currentHref: browseRoute });
  const headingRows = boardSearch?.ambiguous && view.communityBoardGroups?.length
    ? view.communityBoardGroups.flatMap((group) => group.rows || [])
    : (view.rows || []);
  const headingLabels = disambiguateBrowseCardHeadings(view.facet, headingRows);
  const renderCard = (row) => {
    const href = rowHref(view.facet, row);
    const title = rowTitle(view.facet, row) || "Untitled record";
    const headingLabel = headingLabels.get(rowId(view.facet, row)) || title;
    const agency = view.facet === "zoning" ? "" : rowAgency(view.facet, row);
    const actionTime = browseActionTime(view.facet, row);
    const place = view.facet === "people-list" ? "" : rowPlace(view.facet, row);
    const interaction = view.facet === "meetings"
      ? meetingsCardInteractionProjection({
        meeting_id: row.meeting_id,
        request_id: row.request_id,
        title,
        source_url: row.source_url,
        source_label: meetingOriginLabel(row.meeting_origin),
      })
      : view.facet === "rules"
        ? rulesCardInteractionProjection({
          request_id: rowId(view.facet, row),
          rulemaking_id: groundedRulemakingId(row),
          title,
        })
        : objectCardInteractionProjection({ target: href ? { href, label: title } : null });
    const titleMarkup = interaction.target
      ? renderObjectCardTitle(interaction, {
        entityKind: browseCardEntityKind(view.facet, row),
        className: ["rules", "meetings"].includes(view.facet)
          ? "ui-object-card-title"
          : "browse-record-link ui-object-card-title",
        // Only override label markup when the visible heading must diverge
        // from the publisher title for uniqueness; keep canonical HTML otherwise.
        ...(headingLabel !== title
          ? { labelMarkup: `<span lang="en" dir="ltr">${esc(headingLabel)}</span>` }
          : {}),
        escape: esc,
      })
      : `<span lang="en" dir="ltr">${esc(headingLabel)}</span>`;
    const copyMarkup = renderObjectCardCopy(interaction, { label: "Copy link", escape: esc });
    const reportMarkup = view.facet === "contracts" && (row.procurement_id || row.canonical_href)
      ? renderReportIssueAffordance(buildContractReportTarget(row), { escape: esc })
      : "";
    const sourceHandoff = interaction?.external_handoffs?.[0];
    const sourceMarkup = view.facet === "meetings" && row.source_system === "community_board" && !sourceHandoff
      ? staticFact({ label: meetingOriginLabel(row.meeting_origin), className: "browse-source-fact", escape: esc })
      : "";
    const meetingSourceDetails = sourceHandoff
      ? `<div class="ui-object-card-handoffs">${officialSourceLink({ href: sourceHandoff.href, label: sourceHandoff.label, escape: esc })}</div>`
      : "";
    const calendarReceipt = row.meeting_origin === "official_community_board_calendar"
      ? row.observed_receipt || row.source_provenance?.observed_receipt || null
      : null;
    const calendarObserved = calendarReceipt?.observed_at
      ? renderedDate(String(calendarReceipt.observed_at).slice(0, 10))
      : null;
    const calendarParserStatus = calendarReceipt?.status === "ok" && calendarReceipt?.parser
      ? "Parser OK"
      : "Parser status unavailable";
    const calendarCoverageMarkup = calendarReceipt
      ? `<p class="browse-calendar-coverage" data-calendar-parser-status="${calendarReceipt.status === "ok" && calendarReceipt.parser ? "ok" : "unknown"}">${calendarObserved ? `Calendar observed ${calendarObserved}` : "Calendar observation date unavailable"} · ${esc(calendarParserStatus)}</p>`
      : "";
    const agencyIdentity = agency ? resolveAgencyIdentity(agency) : null;
    const agencyId = agencyIdentity && (view.facet === "contracts" ? contractAgencyId(agency, agencyIdentity.canonical_id) : agencyIdentity.canonical_id);
    const agencyMarkup = agencyIdentity
      ? renderEntityPivotLink({
        relation_label: view.facet === "zoning" ? "applicant agency" : "published by agency",
        target_kind: "agency",
        target_id: agencyId,
        target_name: agency,
        canonical_href: `/agencies/${encodeURIComponent(agencyId)}/`,
        source: {
          kind: view.facet === "zoning" ? "project" : "notice",
          id: rowId(view.facet, row),
          name: title,
          canonical_href: href || null,
        },
      }, { className: "browse-agency-link", escape: esc, showKind: true, showRelation: view.facet !== "contracts" })
      : "";
    const boardEdge = view.facet === "meetings" ? communityBoardMeetingEdgeFromRow(row) : null;
    const boardId = view.facet === "meetings"
      ? boardEdge?.from?.replace(/^community-board:/, "")
        || row.institution_refs?.board_ref?.replace(/^community-board:/, "")
        || row.board_id
        || communityBoardIdFromRow(row)
      : null;
    const boardHref = boardEdge?.board_href || communityBoardPageHref(boardId);
    const boardName = row.board_name || boardEdge?.board_name || communityBoardShortLabel(boardId);
    const exactBoardReference = row.source_system === "community_board"
      && row.board_id === boardId
      && row.institution_refs?.board_ref === `community-board:${boardId}`;
    const boardMarkup = boardId && boardHref
      && (communityBoardMeetingEdgeAccepted(boardEdge) || exactBoardReference)
      ? renderEntityPivotLink({
        relation_label: "hosted by community board",
        target_kind: "community-board",
        target_id: boardId,
        target_name: boardName,
        canonical_href: boardHref,
        source: { kind: "meeting", id: row.meeting_id || rowId(view.facet, row), name: title, canonical_href: href || null },
      }, { className: "browse-community-board-link", escape: esc, showKind: true })
      : boardId
        ? `<span class="browse-community-board-reference" data-community-board-state="${esc(boardEdge?.status || "unknown")}">Hosted by ${esc(boardName || "community board")}</span>`
        : "";
    const civicObject = row?.civic_object;
    const peopleInstitutionMarkup = view.facet === "people-list"
      ? peopleOrganizationInstitutionMarkup(row, title)
      : "";
    const peopleCommunityBoard = view.facet === "people-list" && civicObject?.kind === "community-board";
    const peopleCommunityBoardDetail = peopleCommunityBoard && row.detail ? ` · ${esc(row.detail)}` : "";
    const detailMarkup = civicObject && row.detail && !peopleCommunityBoard
      ? `<p class="browse-static-detail">${esc(row.detail)}</p>`
      : "";
    const assertionInspectHref = String(row.assertion_inspect_href || "").trim();
    const assertionMarkup = /^\/assertions\/(?:\?subject=[A-Za-z0-9%._:-]+|[A-Za-z0-9%._:-]+\/?)$/.test(assertionInspectHref)
      ? `<p class="browse-record-evidence"><a href="${esc(assertionInspectHref)}">Inspect evidence graph</a></p>`
      : "";
    const civicObjectAttributes = civicObject
      ? ` data-civic-object-kind="${esc(civicObject.kind || "record")}" data-civic-object-id="${esc(civicObject.id || "")}"`
      : "";
    const peopleListAttributes = view.facet === "people-list"
      ? ` id="people-row-${esc(String(civicObject?.id || "").replace(/[^A-Za-z0-9_-]/g, "-"))}" data-people-organization-row data-row-kind="${esc(civicObject?.kind || "")}" data-institution="${esc(row.institution || "")}" data-relation-state="${esc(row.relation_state || "unknown")}" data-search-text="${esc(row.search_text || "")}"${row.body_id ? ` data-board-projection="organization" data-body-id="${esc(row.body_id)}"` : ""}`
      : "";
    // People and organizations are a directory of entities, not dated
    // records, so they keep their directory row rather than the record card.
    if (view.facet === "people-list") {
      const date = renderedDate(rowDate(view.facet, row));
      const typedMetadata = civicObject && row.show_civic_metadata !== false
        ? [
          civicObject.kind_label || civicObject.kind,
          row.show_relation_state !== false && row.relation_state
            ? String(row.relation_state).replaceAll("-", " ")
            : "",
        ].filter(Boolean).map((label) => staticFact({ label, className: "browse-object-fact", escape: esc })).join(" · ")
        : "";
      return `<article class="browse-static-record${view.facet === "people-list" ? " people-org-row" : ""}"${peopleListAttributes} data-record-id="${esc(rowId(view.facet, row) || "")}"${civicObjectAttributes} data-meeting-origin="${esc(row.meeting_origin || "")}"${boardId ? ` data-community-board-id="${esc(boardId)}"` : ""}>
                ${interaction.target ? `<div class="ui-object-card-primary"><h3 data-source-title="${esc(title)}">${titleMarkup}</h3>${copyMarkup}${reportMarkup}</div>` : `<h3 data-source-title="${esc(title)}">${titleMarkup}</h3>`}
        <p class="browse-static-meta">${[typedMetadata, peopleInstitutionMarkup, agencyMarkup, boardMarkup, date, place && staticFact({ label: place, className: "browse-place-fact", escape: esc }), sourceMarkup].filter(Boolean).join(" · ")}${peopleCommunityBoardDetail}</p>
        ${detailMarkup}${view.facet === "contracts" ? renderProcurementRowCoverageHtml(row) : ""}
        ${assertionMarkup}
        ${meetingSourceDetails}
        ${calendarCoverageMarkup}
      </article>`;
    }
    const deadline = actionTime
      ? recordCardDeadline(actionTime.date, { now: view.asOf || null, label: actionTime.label, mode: view.facet === "contracts" ? "left" : "in" })
      : recordCardDeadline(rowDate(view.facet, row), { mode: "none" });
    // Facts that carry their own link (a hosting board, an institution) keep
    // their pivot markup; every other fact is plain text in the card's one line.
    const linkedFacts = [peopleInstitutionMarkup, boardMarkup].filter(Boolean).join(" · ");
    const card = recordCardData({
      id: rowId(view.facet, row) || "",
      kind: BROWSE_CARD_KIND[view.facet] || "record",
      kindLabel: civicObject?.kind_label || civicObject?.kind || BROWSE_CARD_KIND_LABEL[view.facet] || "",
      agency: agencyMarkup ? "" : agency,
      deadline,
      title: headingLabel,
      href,
      facts: view.facet === "zoning"
        ? landListFacts(row)
        : [
          civicObject && row.show_civic_metadata !== false && row.show_relation_state !== false && row.relation_state
            ? String(row.relation_state).replaceAll("-", " ")
            : "",
          place ? { text: place, className: "browse-place-fact" } : "",
          sourceMarkup ? { text: meetingOriginLabel(row.meeting_origin), className: "browse-source-fact" } : "",
        ],
      primary: href ? { label: "Open the record", href } : null,
    });
    return renderRecordCardHTML(card, {
      esc,
      tag: "article",
      heading: "h3",
      className: `browse-static-record${view.facet === "people-list" ? " people-org-row" : ""}`,
      attributes: `${peopleListAttributes} data-record-id="${esc(rowId(view.facet, row) || "")}"${civicObjectAttributes} data-meeting-origin="${esc(row.meeting_origin || "")}"${boardId ? ` data-community-board-id="${esc(boardId)}"` : ""}`,
      headingAttributes: ` data-source-title="${esc(title)}"`,
      slots: {
        agency: agencyMarkup,
        title: titleMarkup,
        afterTitle: `${copyMarkup}${reportMarkup}`,
        afterFacts: `${linkedFacts ? `<p class="browse-static-meta">${linkedFacts}${peopleCommunityBoardDetail}</p>` : ""}${detailMarkup}${view.facet === "contracts" ? renderProcurementRowCoverageHtml(row) : ""}`,
        end: `${assertionMarkup}${meetingSourceDetails}${calendarCoverageMarkup}`,
      },
    });
  };
  const cards = boardSearch?.ambiguous && view.communityBoardGroups?.length
    ? view.communityBoardGroups.map((group) => `<section class="browse-community-board-group" data-community-board-group="${esc(group.bodyId || "unresolved")}">
        <h2>${esc(group.label)}${group.preferred ? " · context match" : ""}</h2>
        ${group.rows.map(renderCard).join("")}
      </section>`).join("")
    : view.rows.map(renderCard).join("");
  const summary = `<p class="browse-static-summary" data-build-summary data-scope-count="${esc(view.total)}" data-as-of="${esc(view.asOf || "")}" data-requested-as-of="${esc(view.requestedAsOf || "")}">${esc(view.config.label)} · ${view.total} available ${view.total === 1 ? "record" : "records"}${view.asOf ? ` · updated ${esc(view.asOf)}` : ""}</p>`;
  const procurementCoverage = view.facet === "contracts"
    ? renderProcurementCoverageHtml({
      observed_count: view.procurementCoverage?.observed_count,
      publisher_count: view.procurementCoverage?.publisher_count,
      facet_empty: view.total === 0,
    })
    : "";
  const asOfMismatch = view.asOfMismatch
    ? `<p class="note warn browse-as-of-mismatch" role="status">This agency link names the ${esc(view.requestedAsOf)} snapshot; the current Browse snapshot is ${esc(view.asOf)}.</p>`
    : "";
  const semanticLane = view.facet === "rules"
    ? renderRulesSemanticLane(view.semanticLane, {
      escape: esc,
      t: (key) => ({
        rules_semantic_heading: "Related-language matches",
        rules_semantic_partial: "Reviewed pilot with partial coverage",
        rules_semantic_match: "Related to your search",
        rules_semantic_source_passage: "Source passage",
        rules_semantic_open_rule: "Open rule",
        rules_semantic_unavailable: "Related-language matches are unavailable.",
        rules_semantic_held: "No related-language matches meet these filters.",
        rules_semantic_not_yet_observed: "This reviewed pilot does not cover that search yet.",
      })[key] || key,
    })
    : "";
  // A contracts list leads with its records. The follow panel repeats the Follow
  // control the toolbar already carries, and the related-records rail is a
  // long reference list: it follows the records, closed, instead of pushing
  // the first solicitation down the page.
  const contractsFirst = view.facet === "contracts";
  const leadFollow = contractsFirst ? "" : followDiscovery;
  const leadRail = contractsFirst ? "" : edgeRail;
  const trailRail = contractsFirst && edgeRail
    ? `<details class="browse-edge-disclosure" data-browse-edge-disclosure><summary>Related agencies</summary>${edgeRail}</details>`
    : "";
  const citeRow = renderBrowseCiteRow(view);
  return `<div class="browse-build-view" data-build-rendered="browse" data-browse-facet="${esc(view.facet)}">${traversal}${summary}${contractsDiscoveryHtml(view)}${contractsFreshnessNoticeHtml(view)}${procurementCoverage}${asOfMismatch}${scopeChip}${calendarSubscription}${leadFollow}${boardInstitutionPivot}${boardDisambiguation}${leadRail}${contextualSuggestions}${renderBrowseConnections(view.connections)}${renderBrowseRelations(view.relations, { anchored: Boolean(view.connections?.trace) })}${disclosure}${semanticLane}${cards}${trailRail}${citeRow}</div>`;
}

/**
 * "Cite or reproduce" at the foot of a list. The citation names the list and
 * its filters, the official sources, the published list file it was read
 * from and the day that file was retrieved. A list has no single record date.
 * Lists have no as-of read; Download the query appears only with a receipt.
 */
export function renderBrowseCiteRow(view) {
  if (!view?.config) return "";
  const filters = [...new URLSearchParams(view.scopeSearch || "")]
    .filter(([, value]) => String(value || "").trim())
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
  const route = `${view.config.route}${view.scopeSearch ? `?${view.scopeSearch}` : ""}`;
  const dataPath = view.config.dataPath ? `https://cityscroll.org${view.config.dataPath}` : "";
  return renderCiteOrReproduce({
    name: `${view.config.label}: ${view.total} ${view.total === 1 ? "record" : "records"}${filters ? ` (${filters})` : ""}`,
    source: view.config.sources || null,
    release: dataPath,
    retrievedDate: view.retrievedAt || null,
    url: route,
    receipt: view.queryReceipt || null,
    headingId: "browse-cite-heading",
    escape: esc,
  });
}

export function browseAssetPath(facet) {
  return BROWSE_FACETS[facet]?.dataPath || null;
}

export function browseContainerId(facet) {
  return BROWSE_FACETS[facet]?.container || null;
}
