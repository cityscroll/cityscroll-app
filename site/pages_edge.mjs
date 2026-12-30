import { guideLocaleRedirect } from "./guide_navigation.mjs";
import { nearYouRootSearchSelectsLegacy } from "./near_you_root_params.mjs";
import { BROWSE_FACETS, BROWSE_OBJECTS, buildBrowseView, renderBrowseView } from "./browse_view.mjs";
import { BROWSE_CONCEPTS } from "./browse_concept_view.mjs";
import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import { agencyRouteAliasTarget, resolveAgencyIdentity } from "./agency_identity.mjs";
import {
  agencyYearReviewPath,
  agencyYearReviewSharePath,
  buildAgencyYearReview,
  cityYearReviewPath,
  loadAgencyYearReview,
  loadCityYearReview,
  renderAgencyYearReviewDocument,
  renderCityYearReviewDocument,
  renderCityYearReviewShareImage,
  renderYearReviewShareImage,
  reviewedAgencyId,
} from "./agency_year_review.mjs";
import { renderAgencyIdentityCoverageSection } from "./civic_institution_identity_coverage.mjs";
import {
  agencyRouteUncertaintyKind,
  defaultRouteIdentityReport,
  projectInstitutionProfileNavigation,
  renderInstitutionUncertaintyDocument,
} from "./civic_institution_profile_navigation.mjs";
import { renderMeetingOutcomesFirstPaint } from "./meeting_outcomes_static.mjs";
import { renderMeetingDocument } from "./meeting_document.mjs";
import { stampAgendaSegmentIds } from "./meeting_agenda_segments.mjs";
import { renderProcurementDocument } from "./procurement_document.mjs";
import { buildVendorDocumentView, primeVendorDosLookup, readVendorContracts } from "./vendor_document.mjs";
import { handleVendorDirectory, vendorPageResponse } from "./vendor_capability_page.mjs";
import { OVERSIGHT_TO_LEAD_SLUGS, oversightFindingPage } from "./oversight_pages.mjs";
import { PROCUREMENT_OVERSIGHT_URL, PUBLISHED_BID_COMPETITION_PATH, PUBLISHED_FINDINGS_PATH, withPublishedBidCompetition, withPublishedFindings } from "../capabilities/procurement_oversight.mjs";
import { capitalProjectRoute, handleCapitalProjectPage } from "./capital_project_page.mjs";
import { handleMtaContractPage, mtaContractRoute } from "./mta_contract_page.mjs";
import { caseDatedRoute, handleLeadsFeed, handleLeadsFrontPage, leadsRoute } from "./leads_page.mjs";
import { handleLeadPage } from "./lead_page.mjs";
import { handleDatedCasePage } from "./dated_case_page.mjs";
import { caseRoute, handleCasePage } from "./case_page.mjs";
import { handleLeadQuestionsPage, LEAD_QUESTIONS_PATH } from "./lead_questions_page.mjs";
import { handleLeadMethodPage } from "./lead_method_page.mjs";
import { procurementCanonicalHref } from "./procurement_object_contract.mjs";
import { vendorStem } from "./vendor_stem.mjs";
import {
  canonicalContractsPath,
  loadContractsPage,
  parseContractsQuery,
  renderContractsCapabilityPage,
  renderContractsCapabilityXml,
} from "./contracts_capability_page.mjs";
import { loadRulesPage, parseRulesQuery, renderRulesCapabilityPage, renderRulesCapabilityXml } from "./rules_capability_page.mjs";
import { loadExamsPage, parseExamsQuery, renderExamsCapabilityPage, renderExamsCapabilityXml } from "./exams_capability_page.mjs";
import { wantsSemanticXml } from "../capabilities/semantic_view_projection.mjs";
import { isLifecycleStageList } from "./procurement_lifecycle_spine.mjs";
import { lifecycleSpineAssetTags, renderProcurementLifecycleSpineHtml } from "./procurement_lifecycle_spine_view.mjs";
import { buildProjectContextView, renderProjectContextHtml } from "./procurement_project_context.mjs";
import procurementProjectContextMaterialization from "./data/procurement_project_context.json" with { type: "json" };
import procurementContractLifecycleMaterialization from "./data/procurement_contract_lifecycle.json" with { type: "json" };
import {
  contractLifecycleForNotice,
  paymentEvidenceFromLifecycle,
  renderProcurementPaymentEvidenceHtml,
} from "./procurement_payment_place_context.mjs";
import { procurementShardPathForId } from "./procurement_read_model_shards.mjs";
import {
  ProcurementGroupError,
  createHttpGroupTransport,
  procurementGroupReadsEnabled,
  readProcurementObject,
  withProcurementGroup,
} from "./procurement_release_reader.mjs";
import { meetingCalendarICS } from "./hearing_attend_pack.mjs";
import rulesSemanticLaneArtifact from "./data/rules_semantic_lane.json" with { type: "json" };
import { NOTICE_MODULE_PRELOADS } from "./notice_module_preload.mjs";
import { noticeEdgeCacheOutcome, noticeEdgeInstant, noticeEdgeTimingHeader } from "./notice_edge_response.mjs";
import { renderNoticeMandateBacklinksForId } from "./notice_mandate_backlinks.mjs";
import {
  projectNoticeSubjectLinks,
  renderNoticeSubjectLinksHtml,
} from "./notice_subject_projection.mjs";
import {
  noticeHeading,
  renderNoticeCiteRow,
  renderNoticeFootHtml,
  renderNoticeHeadHtml,
  renderNoticeReferenceRowHtml,
} from "./notice_reader_head.mjs";
import { noticeConnectedRecordsHtml } from "./connected_records_section.mjs";
import {
  findMandateById,
  noticeEvidenceForMandate,
  relatedCivicEdgesForMandate,
  renderMandateDocument,
} from "./mandate_document.mjs";
import {
  joinMandateToProvisions,
  joinsForProvision,
  mandateRowsFromLookup,
} from "./statutory_mandate_provision_join.mjs";
import { PROPERTY_LAYERS } from "../capabilities/property.mjs";
import { canonicalizeBrowseUrl, legacyBrowseRecordSearchTarget, LEGACY_ROUTE_PARAMETERS } from "./route_migration.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { renderEntityPivotLink } from "./edge_summary.mjs";
import { buildLocalConstellation, renderLocalConstellationHTML } from "./local_constellation.mjs";
import {
  filterNoticeConstellationNeighbors,
  formatNoticeMoment,
  noticeDeadline,
  noticeMoreToolsSummaryLabel,
  renderNoticeEnrichmentRegion,
  renderNoticeMoreToolsDisclosure,
  renderNoticeTextHtml,
  representedNoticeRelationships,
} from "./notice_reader_presentation.mjs";
import {
  communityBoardMeetingEdgeAccepted,
  communityBoardMeetingEdgeFromRow,
} from "./community_board_institution_edges.mjs";
import { communityBoardPageHref } from "./community_board_links.mjs";
import {
  gateNodePageRender,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderDocumentContextBack,
  renderNodeFooter,
} from "./civic_document_chrome.mjs";
import {
  externalReturnSpec,
  formatBridgeHref,
  resolveProcurementBridge,
} from "./external_bridge.mjs";
import {
  buildCanonicalDocumentReportTarget,
  buildCanonicalDocumentRelationshipReportTarget,
  renderReportIssueAffordance,
} from "./report_issue.mjs";
import { renderRulemakingDocument } from "./rulemaking_document.mjs";
import { renderRegulatoryAgendaDocument } from "./regulatory_agenda_document.mjs";
import regulatoryAgenda from "./data/regulatory_agenda.json" with { type: "json" };
import { buildRulemakingObjects, rulemakingObjectForId } from "../worker/src/lib/rulemaking.mjs";
import { buildCommitteeDocumentView, renderCommitteeDocument } from "./committee_document.mjs";
import { buildLandProjectDocumentView, normalizeLandProjectId, renderLandProjectDocument } from "./land_project_document.mjs";
import { buildOfficialDocumentView, normalizeOfficialId, renderOfficialDocument } from "./official_document.mjs";
import { renderComposedObjectDocument } from "./composed_object_documents.mjs";
import { buildParcelSpineView, parcelSpineShardPath, PARCEL_SPINE_DATA_ROOT, resolveParcelSpineRecord } from "./parcel_open_data_spines.mjs";
import { buildLegislativeMatterDocument, renderLegislativeMatterDocument } from "./legislative_matter_document.mjs";
import { resolvePublishedMatterLookup } from "./matter_publication_generation.mjs";
import { renderNoticeBitemporalHistory } from "./civic_time_ledger.mjs";
import {
  projectResearchTools,
  renderResearchNavigation,
} from "./research_discovery.mjs";
import {
  buildPublicAssertionGraph,
  hydratePublicAssertionInspector,
  renderAssertionInspectorDocument,
} from "./assertion_inspector.mjs";
import { DATA_HEALTH_PATH, isDataHealthPath } from "./data_health_navigation.mjs";
import { handleRecordDatesPage } from "./record_dates_page.mjs";
import {
  ADMIN_CODE_MANIFEST,
  lookupAdminCodeCitation,
  renderAdminCodeProvisionDocument,
} from "./admin_code.mjs";
import { provisionBackfill, provisionHistoricalChanges } from "./code_history_backfill.mjs";
import { safeConsultationId, buildConsultationCollection, renderConsultationCollectionDocument } from "./consultation_documents.mjs";

import { landProjectHref } from "./land_project_route.mjs";
const CITY_RECORD_SODA = "https://data.cityofnewyork.us/resource/dg92-zbpx.json";
const NOTICE_READ_MODEL = "https://api.cityscroll.org/notice";
const RULES_READ_MODEL = "https://api.cityscroll.org/rules";
const LAND_PROJECT_READ_MODEL = "https://api.cityscroll.org/land-project";
const LAND_STEPS_READ_MODEL = "https://api.cityscroll.org/land-steps";
// The Worker serves the content-addressed R2 data plane on its API host. A release
// published there can be newer than the static copy this Pages deployment ships.
const SHARED_MEETING_DATA_ORIGIN = "https://api.cityscroll.org";
const SHARED_MEETING_INDEX_PATH = "/data/shared_meeting_read_model.json";
const NOTICE_FIELDS = [
  "request_id", "start_date", "event_date", "due_date", "agency_name",
  "type_of_notice_description", "section_name", "short_title", "pin",
  "category_description", "selection_method_description", "street_address_1",
  "additional_description_1", "vendor_name",
].join(",");

function esc(value) {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function firstNoticeAttachmentUrl(row) {
  const value = row?.document_links;
  const candidate = Array.isArray(value) ? value[0] : value && typeof value === "object" ? (value.url || value.href || value.link) : value;
  if (!candidate) return null;
  try {
    const url = new URL(String(candidate).replaceAll("&amp;", "&"));
    const documentId = url.searchParams.get("documentId") || url.searchParams.get("DocumentID") || url.searchParams.get("documentid");
    if (url.protocol !== "https:" || url.hostname !== "a856-cityrecord.nyc.gov" || !/^\/Search\/GetFile$/i.test(url.pathname) || !documentId) return null;
    return url.href;
  } catch (_error) {
    return null;
  }
}

function safeId(pathname) {
  const match = pathname.match(/^\/notices\/([A-Za-z0-9_-]{1,80})\/?$/);
  return match ? match[1] : null;
}

function safeRulemaking(pathname) {
  const match = pathname.match(/^\/rules\/([^/?#]{1,700})\/?$/);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1]);
    return id.startsWith("rulemaking:") && id.length <= 700 ? id : null;
  } catch {
    return null;
  }
}

function safeRegulatoryAgendaItem(pathname) {
  const match = pathname.match(/^\/rules\/agenda\/([^/?#]{1,700})\/?$/);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1]);
    return id.startsWith("regulatory-agenda-item:") && id.length <= 700 ? match[1] : null;
  } catch {
    return null;
  }
}

function safeMeeting(pathname) {
  const match = pathname.match(/^\/meetings\/([^/?#]{1,320})\/?$/);
  return match ? match[1] : null;
}

function safeMatter(pathname) {
  const match = pathname.match(/^\/matters\/(\d+)\/?$/);
  return match ? match[1] : null;
}

function safeProcurement(pathname) {
  const match = pathname.match(/^\/procurements\/([^/?#]{1,500})\/?$/);
  return match ? match[1] : null;
}

function safeMandate(pathname) {
  const match = pathname.match(/^\/mandates\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/?$/);
  return match ? match[1] : null;
}

function assertionTarget(url) {
  const match = url.pathname.match(/^\/assertions\/([^/?#]{1,700})\/?$/);
  if (match) {
    try {
      const assertionId = decodeURIComponent(match[1]);
      return assertionId.length <= 512 ? { assertion_id: assertionId } : null;
    } catch {
      return null;
    }
  }
  if (!/^\/assertions\/?$/.test(url.pathname)) return null;
  const subjectRef = String(url.searchParams.get("subject") || "").trim();
  return subjectRef && subjectRef.length <= 320 ? { subject_ref: subjectRef } : null;
}

function safeExamNumber(pathname) {
  const match = pathname.match(/^\/exams\/(\d{4})\/?$/);
  return match ? match[1] : null;
}

function safeMonitorPack(pathname) {
  const match = pathname.match(/^\/following\/packs\/([a-z0-9][a-z0-9-]{0,79})\/?$/);
  return match ? match[1] : null;
}

function safeDistrictDigest(pathname) {
  const match = pathname.match(/^\/districts\/council\/((?:[1-9]|[1-4]\d|5[01]))\/digest\/?$/);
  return match ? match[1] : null;
}

function safeParcel(pathname) {
  const match = pathname.match(/^\/parcels\/(\d{10})\/?$/);
  return match ? match[1] : null;
}

function safeCommittee(pathname) {
  const match = pathname.match(/^\/committees\/(\d+)\/?$/);
  return match ? match[1] : null;
}

function safeLandProject(pathname) {
  const match = pathname.match(/^\/projects\/([A-Za-z0-9][A-Za-z0-9_-]{3,31})\/?$/);
  return match ? normalizeLandProjectId(match[1]) || null : null;
}

function safeAdminCode(pathname) {
  const match = pathname.match(/^\/administrative-code\/([^/?#]{1,80})\/?$/);
  return match ? match[1] : null;
}

function safeConsultations(pathname) {
  if (/^\/consultations\/?$/.test(String(pathname || ""))) return { id: null };
  const id = safeConsultationId(pathname);
  return id ? { id } : null;
}

export function browseFacet(pathname) {
  const match = pathname.match(/^\/browse(?:\/([^/]+))?\/?$/);
  if (!match) return null;
  const facet = match[1];
  if (!facet) return null;
  return Object.hasOwn(BROWSE_FACETS, facet) ? facet : null;
}

export function browseConcept(pathname) {
  const match = String(pathname || "").match(/^\/browse\/([^/]+)\/?$/);
  return match && Object.hasOwn(BROWSE_CONCEPTS, match[1]) ? match[1] : null;
}

export function browseObject(pathname) {
  const match = String(pathname || "").match(/^\/browse\/([^/]+)\/?$/);
  return match && Object.hasOwn(BROWSE_OBJECTS, match[1]) ? match[1] : null;
}

export function browseRoute(pathname) {
  const match = String(pathname || "").match(/^\/browse(?:\/([^/]+))?\/?$/);
  if (!match) return { kind: "other", facet: null };
  if (!match[1]) return { kind: "landing", facet: null };
  const facet = browseFacet(pathname);
  const concept = browseConcept(pathname);
  const object = browseObject(pathname);
  if (concept) return { kind: "concept", concept };
  if (object) return { kind: "object", object };
  return facet ? { kind: "facet", facet } : { kind: "unknown", facet: match[1] };
}

/** The bare vendor directory, with or without its trailing slash. */
export function isVendorDirectoryPath(pathname) {
  return /^\/vendors\/?$/.test(String(pathname || ""));
}

function entityDocument(pathname) {
  const match = pathname.match(/^\/(agencies|vendors|officials)\/([^/]{1,320})\/?$/);
  return match ? { family: match[1], id: match[2] } : null;
}

function agencyYearReviewRoute(pathname) {
  const match = String(pathname || "").match(/^\/(agency|agencies)\/([^/]{1,320})\/(\d{4})-year-in-review(?:\/(share\.svg)?)?$/);
  return match ? { family: match[1], segment: match[2], year: match[3], share: match[4] === "share.svg" } : null;
}

// The City-wide edition. This must match before the entity route, which would
// otherwise read the year segment as an agency named "2025-year-in-review".
function cityYearReviewRoute(pathname) {
  const match = String(pathname || "").match(/^\/agencies\/(\d{4})-year-in-review(?:\/(share\.svg)?)?$/);
  return match ? { year: match[1], share: match[2] === "share.svg" } : null;
}

// A finding about City contracting, or its table.
function oversightFindingRoute(pathname) {
  const match = String(pathname || "").match(/^\/oversight\/(?!index\.html$)([^/]{1,80})(\/(.*))?$/);
  return match ? { slug: match[1], slash: Boolean(match[2]), file: match[3] || "" } : null;
}

export function edgeRequestKind(urlValue) {
  const url = new URL(urlValue);
  if (assertionTarget(url)) return "assertion";
  if (safeRegulatoryAgendaItem(url.pathname)) return "regulatory-agenda-item";
  if (safeRulemaking(url.pathname)) return "rulemaking";
  if (safeId(url.pathname)) return "notice";
  if (safeMandate(url.pathname)) return "mandate";
  if (safeMatter(url.pathname)) return "matter";
  if (safeMeeting(url.pathname)) return "meeting";
  if (safeProcurement(url.pathname)) return "procurement";
  if (safeExamNumber(url.pathname)) return "exam";
  if (safeMonitorPack(url.pathname)) return "monitor-pack";
  if (safeDistrictDigest(url.pathname)) return "district-digest";
  if (safeParcel(url.pathname)) return "parcel";
  if (safeLandProject(url.pathname)) return "land-project";
  if (safeCommittee(url.pathname)) return "committee";
  if (safeAdminCode(url.pathname)) return "legal-code";
  if (safeConsultations(url.pathname)) return "consultation";
  if (browseFacet(url.pathname) || browseConcept(url.pathname) || browseObject(url.pathname) || browseRoute(url.pathname).kind === "landing") return "browse";
  if (capitalProjectRoute(url.pathname)) return capitalProjectRoute(url.pathname).kind === "project" ? "capital-project" : "capital-projects";
  if (mtaContractRoute(url.pathname)) return mtaContractRoute(url.pathname).kind === "contract" ? "mta-contract" : "mta-contracts";
  const leads = leadsRoute(url.pathname);
  if (leads) return leads.kind === "front" || leads.kind === "feed" || leads.kind === "method" ? "leads" : leads.kind === "questions" ? "lead-questions" : leads.kind;
  if (/^\/investigate(?:\/(?:index\.html?)?)?$/i.test(url.pathname)) return "lead-questions";
  if (caseDatedRoute(url.pathname) || caseRoute(url.pathname)) return "case";
  if (oversightFindingRoute(url.pathname)) return "oversight-finding";
  if (cityYearReviewRoute(url.pathname)) return "city-year-review";
  if (agencyYearReviewRoute(url.pathname)) return "agency-year-review";
  if (entityDocument(url.pathname)) return "entity";
  if (isVendorDirectoryPath(url.pathname)) return "vendor-directory";
  if (isDataHealthPath(url.pathname)) return "data-health";
  // Production routes every path in these families to the worker (site/_routes.json).
  if (RETIRED_FALLBACK_FAMILIES.some((family) => url.pathname === family.prefix.slice(0, -1) || url.pathname.startsWith(family.prefix))) return "retired-fallback";
  return "asset";
}

function adminCodeUnavailableResponse(request, status = 404) {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=60, s-maxage=60",
    "X-Content-Type-Options": "nosniff",
  };
  const body = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Administrative Code provision not found · CityScroll</title></head><body><main><h1>Administrative Code provision not found</h1><p><a href=\"/\">Back to CityScroll</a></p></main></body></html>";
  return request.method === "HEAD" ? new Response(null, { status, headers }) : new Response(body, { status, headers });
}

async function handleAdminCode(request, env, encodedCitation) {
  let citation;
  try { citation = decodeURIComponent(encodedCitation); } catch (_error) { return adminCodeUnavailableResponse(request, 400); }
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const manifestResponse = await staticAsset(env, snapshotRequest, "/data/legal_code/manifest.json");
  const liveManifest = manifestResponse.ok ? await manifestResponse.json().catch(() => null) : null;
  const legalRelease = manifestResponse.headers.get("x-cityscroll-data-release");
  const manifest = liveManifest || ADMIN_CODE_MANIFEST;
  const entry = lookupAdminCodeCitation(citation, manifest);
  if (!entry) return adminCodeUnavailableResponse(request, liveManifest ? 404 : 503);
  const response = await staticAsset(env, snapshotRequest, `/data/legal_code/${entry.shard}`);
  if (!response.ok || (legalRelease && response.headers.get("x-cityscroll-data-release") !== legalRelease)) {
    return adminCodeUnavailableResponse(request, 503);
  }
  let row = null;
  try {
    const payload = await response.json();
    row = Array.isArray(payload?.rows) ? payload.rows.find((candidate) => candidate.id === entry.id) : null;
  } catch (_error) {
    row = null;
  }
  if (!row) return adminCodeUnavailableResponse(request);
  let mandateJoins = [];
  try {
    const obligationsResponse = await staticAsset(env, snapshotRequest, "/data/agency_obligations_lookup.json");
    const lookup = obligationsResponse.ok ? await obligationsResponse.json() : null;
    mandateJoins = joinsForProvision(row.id, mandateRowsFromLookup(lookup), {
      lookupProvision: (value) => lookupAdminCodeCitation(value, manifest),
    });
  } catch (_error) {
    mandateJoins = [];
  }
  const html = renderAdminCodeProvisionDocument(row, {
    currentHref: request.url,
    mandateJoins,
    backfill: provisionBackfill(row.id),
    changes: provisionHistoricalChanges(row.id),
  });
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD" ? new Response(null, { status: 200, headers }) : new Response(html, { status: 200, headers });
}

async function handleAssertion(request, env, selector) {
  const snapshot = await staticAsset(env, request, "/data/entity_intelligence_lookup.json");
  let view = null;
  if (snapshot.ok) {
    try {
      const projection = buildPublicAssertionGraph(await snapshot.json());
      view = hydratePublicAssertionInspector(projection, selector);
    } catch (_error) {
      view = null;
    }
  }
  if (!view) {
    return new Response(
      "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Assertion not found · CityScroll</title></head><body><main><h1>Assertion not found</h1><p><a href=\"/browse/\">Browse civic records</a></p></main></body></html>",
      {
        status: 404,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=60",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }
  const html = renderAssertionInspectorDocument(view, { currentHref: request.url });
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD"
    ? new Response(null, { status: 200, headers })
    : new Response(html, { status: 200, headers });
}

async function loadHearingContextAgendaArtifact(env, request) {
  const response = await staticAsset(env, request, "/data/community_board_hearing_context.json");
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch (_error) {
    return null;
  }
}

/**
 * Attach already-materialized board agenda segments at meeting-detail load
 * time. Segments stay off the shared meeting catalog payload; the hearing-
 * context artifact remains the source of truth. Participation is copied only
 * from the matched meeting entry so one board's forms never bleed onto another.
 */
export function attachHearingContextAgendaSegments(record, hearingContext) {
  if (!record || !hearingContext || !Array.isArray(hearingContext.boards)) return record;
  const match = hearingContext.boards.find((entry) => {
    const segments = entry?.hearing?.segments;
    if (!Array.isArray(segments) || !segments.length) return false;
    const sourceUrl = entry?.hearing?.source_url || null;
    const meetingId = sourceUrl ? `meeting:community_board:${sourceUrl}` : null;
    return (
      (meetingId && meetingId === record.meeting_id)
      || (sourceUrl && (
        sourceUrl === record.source_url
        || sourceUrl === record.publisher_identifier
        || sourceUrl === record.record_url
      ))
    );
  });
  if (!match) return record;
  return {
    ...record,
    agenda_segments: stampAgendaSegmentIds(match.hearing.segments),
    agenda_parse_status: "parsed",
    hearing_participation: match.hearing.participation || null,
  };
}

function sharedMeetingRows(payload) {
  return Array.isArray(payload?.rows) ? payload.rows : Array.isArray(payload?.hearings) ? payload.hearings : [];
}

/**
 * Read the published shared meeting catalog from the data plane, but only when
 * its release is newer than the catalog bundled with this deployment.
 *
 * `/data/*` is served from the newest data-plane release, while this edge reads
 * the static copy shipped with the Pages deployment. Between a release and the
 * next deployment the public catalog therefore lists meetings the bundled copy
 * does not contain. The edge consults the data plane only on a miss, so an id
 * the bundle already holds never costs an extra read, and an unreachable data
 * plane leaves the honest not-found result.
 */
export async function loadNewerSharedMeetingCatalog(bundledPayload, {
  origin = SHARED_MEETING_DATA_ORIGIN,
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  const manifests = new Map();
  const fetchJson = async (path) => {
    const url = new URL(path, origin).toString();
    if (manifests.has(url)) return manifests.get(url);
    let value = null;
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "application/json" },
        cf: { cacheTtl: 300, cacheEverything: true },
      });
      value = response.ok ? await response.json() : null;
    } catch (_error) {
      value = null;
    }
    if (path === SHARED_MEETING_INDEX_PATH) manifests.set(url, value);
    return value;
  };
  const manifest = await fetchJson(SHARED_MEETING_INDEX_PATH);
  if (manifest?.schema !== "cityscroll.shared_meeting_read_model.v1") return null;
  const bundledAt = Date.parse(bundledPayload?.generated_at);
  const releasedAt = Date.parse(manifest.generated_at);
  if (Number.isFinite(bundledAt) && Number.isFinite(releasedAt) && releasedAt <= bundledAt) return null;
  const { loadSharedMeetingReadModelDocument } = await import("./shared_meeting_read_model_shards.mjs");
  return loadSharedMeetingReadModelDocument(SHARED_MEETING_INDEX_PATH, fetchJson);
}

async function handleMeeting(request, env, meetingId) {
  let decoded;
  try { decoded = decodeURIComponent(meetingId); } catch (_error) {
    return new Response("Invalid meeting link", { status: 400 });
  }
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  let record = null;
  let payload = null;
  try {
    const { loadSharedMeetingReadModelFromAssets } = await import("./shared_meeting_edge_load.mjs");
    payload = await loadSharedMeetingReadModelFromAssets(staticAsset, env, snapshotRequest);
    record = sharedMeetingRows(payload).find((row) => row?.meeting_id === decoded) || null;
  } catch (_error) {
    record = null;
    payload = null;
  }
  if (!record && payload && decoded.startsWith("meeting:bsa_calendar:")) {
    // The published model is built without the BSA calendar; a session the Meetings list shows resolves here.
    try {
      const bsa = await staticAsset(env, snapshotRequest, "/data/bsa_calendar.json");
      if (bsa.ok) {
        const { withBsaSessions } = await import("./meetings_capability_page.mjs");
        const withSessions = withBsaSessions(payload, await bsa.json());
        record = sharedMeetingRows(withSessions).find((row) => row?.meeting_id === decoded) || null;
        if (record) payload = withSessions;
      }
    } catch (_error) {
      record = null;
    }
  }
  if (!record && /^meeting:[a-z_]+:\S/.test(decoded)) {
    try {
      const released = await loadNewerSharedMeetingCatalog(payload);
      const releasedRecord = sharedMeetingRows(released).find((row) => row?.meeting_id === decoded) || null;
      if (releasedRecord) {
        record = releasedRecord;
        payload = released;
      }
    } catch (_error) {
      // The bundled catalog's not-found result stands.
    }
  }
  if (record) {
    record = attachHearingContextAgendaSegments(
      record,
      await loadHearingContextAgendaArtifact(env, snapshotRequest),
    );
    // Legislative next-event facts read a lookup that is a data-plane release,
    // not part of this deployment. Prime it before the sync meeting document
    // render; a lookup that cannot be read costs only the next-event line.
    let legislativeMatterLookupUnavailable = false;
    try {
      const {
        LEGISLATIVE_MATTER_LOOKUP_PATH,
        ensureLegislativeMatterLookup,
      } = await import("./legislative_hearing_consequence.mjs");
      await ensureLegislativeMatterLookup(async () => {
        const response = await staticAsset(env, snapshotRequest, LEGISLATIVE_MATTER_LOOKUP_PATH);
        if (!response.ok) throw new Error(`legislative matter lookup answered ${response.status}`);
        return response.json();
      });
    } catch (_error) {
      legislativeMatterLookupUnavailable = true;
    }
    const html = renderMeetingDocument(record, payload, {
      currentHref: request.url,
      legislativeMatterLookupUnavailable,
    });
    if (isMeetingDocumentHtml(html, decoded)) {
      const headers = new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
        "X-Content-Type-Options": "nosniff",
      });
      return request.method === "HEAD"
        ? new Response(null, { status: 200, headers })
        : new Response(html, { status: 200, headers });
    }
  }
  const retryHref = `/meetings/${encodeURIComponent(decoded)}/`;
  let officialSource = "";
  if (decoded.startsWith("meeting:community_board:https://")) {
    officialSource = decoded.slice("meeting:community_board:".length);
  } else if (decoded.startsWith("meeting:community_board:http://")) {
    officialSource = decoded.slice("meeting:community_board:".length);
  }
  const officialLink = officialSource.startsWith("https://") || officialSource.startsWith("http://")
    ? `<p><a href="${officialSource.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" rel="noopener noreferrer">Open the official source</a></p>`
    : "";
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Meeting · CityScroll</title></head><body><main><h1>Meeting</h1><p>This meeting is not in the current Meetings view.</p><p><a href="${retryHref.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">Try again</a></p>${officialLink}<p><a href="/browse/meetings/">Browse meetings</a></p></main></body></html>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } },
  );
}

function matterUnavailableResponse(matterId) {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Matter record not found · CityScroll</title></head><body><main><h1>Matter record not found</h1><p>This legislative matter is not in the current CityScroll materialization.</p><p><a href="/browse/meetings/">Browse meetings</a></p></main></body></html>`;
  return new Response(body, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60",
      "X-Content-Type-Options": "nosniff",
      "X-Matter-Id": String(matterId || ""),
    },
  });
}

async function handleMatter(request, env, matterId) {
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const snapshot = await staticAsset(env, snapshotRequest, "/data/legislative_matter_lookup.json");
  let staticLookup = null;
  if (snapshot.ok) {
    try { staticLookup = await snapshot.json(); } catch { staticLookup = null; }
  }
  const published = await resolvePublishedMatterLookup(env, { staticLookup });
  if (!published.lookup) return matterUnavailableResponse(matterId);
  let view = null;
  try {
    view = buildLegislativeMatterDocument(published.lookup, matterId);
  } catch (_error) {
    view = null;
  }
  if (!view) return matterUnavailableResponse(matterId);
  const html = renderLegislativeMatterDocument(view, {
    currentHref: request.url,
    // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; renderLegislativeMatterDocument() itself stays a pure function of its arguments.
    today: new Date().toISOString().slice(0, 10),
  });
  if (!html) return matterUnavailableResponse(matterId);
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
    "X-Matter-Generation": String(view.generation_id || ""),
    "X-Matter-Coverage": String(view.coverage_state || ""),
  };
  return request.method === "HEAD"
    ? new Response(null, { status: 200, headers })
    : new Response(html, { status: 200, headers });
}

function meetingRows(payload) {
  if (Array.isArray(payload?.rows)) return payload.rows;
  if (Array.isArray(payload?.hearings)) return payload.hearings;
  return [];
}

function meetingForCalendar(rows, id) {
  return meetingRows(rows).find((row) => row?.meeting_id === id)
    || meetingRows(rows).find((row) => row?.source_system === "city_record" && (
      row?.request_id === id || row?.source_record_id === id
    ))
    || null;
}

/** Serve a calendar event from the shared materialized meeting projection. */
async function handleMeetingICS(request, env) {
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!id || id.length > 320 || /[\r\n]/.test(id)) return new Response("invalid meeting id", { status: 400 });

  // Load the shared meeting projection from published ASSETS only. Bundling the
  // multi-megabyte JSON into the Pages Function exceeds Cloudflare's 25 MiB
  // uncompressed Function limit once the retained meeting corpus grows. The
  // published document is the index; rows live in bounded shards beside it.
  let snapshot;
  try {
    const { loadSharedMeetingReadModelFromAssets } = await import("./shared_meeting_edge_load.mjs");
    snapshot = await loadSharedMeetingReadModelFromAssets(staticAsset, env, request);
  } catch (_error) {
    return new Response("meeting projection unavailable", { status: 503 });
  }
  if (!snapshot) return new Response("meeting projection unavailable", { status: 503 });
  const record = meetingForCalendar(snapshot, id);
  if (!record) return new Response("meeting not found", { status: 404 });
  const ics = meetingCalendarICS(record);
  if (!ics) return new Response("meeting has no event time", { status: 404 });
  return new Response(ics, {
    status: 200,
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `attachment; filename="meeting-${id.replace(/[^A-Za-z0-9_-]+/g, "-")}.ics"`,
      "Cache-Control": "public, max-age=900, s-maxage=3600, stale-while-revalidate=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const DOCUMENT_LANGS = new Set(["en", "es", "zh-Hans", "ru", "bn", "ht", "ko", "fr", "pl", "ar", "ur"]);

function decodeHtmlAttribute(value) {
  return String(value)
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** True when HTML is a built meeting document for this exact canonical id. */
export function isMeetingDocumentHtml(html, meetingId) {
  if (typeof html !== "string" || !html.match(/\bdata-civic-object-kind\s*=\s*(["'])meeting\1/i)) return false;
  const idMatch = html.match(/\bdata-meeting-id\s*=\s*(["'])(.*?)\1/i);
  return Boolean(idMatch && decodeHtmlAttribute(idMatch[2]) === String(meetingId));
}

/** True when HTML is a built exam document, not the SPA shell or another surface. */
export function isExamDocumentHtml(html) {
  return typeof html === "string" && html.includes('data-exam-document="1"');
}

/**
 * Honest not-found for an exam id with no staffing document.
 * Never fall through to the contracts SPA shell.
 */
export function renderExamUnavailable(examNumber) {
  const id = String(examNumber || "").trim();
  const title = id ? `Exam ${id}` : "Exam";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · CityScroll</title>
<link rel="canonical" href="https://cityscroll.org/exams/${esc(id)}/">
</head>
<body>
<main id="main" class="panel route-item" data-edge-rendered="exam-unavailable" data-exam-number="${esc(id)}" tabindex="-1">
  <p class="ftype">Civil service exam</p>
  <h1 class="rolename">${esc(title)}</h1>
  <p>This exam is not in the current exam guide on CityScroll.</p>
  <p><a href="/browse/exams/">Browse exams</a></p>
</main>
</body>
</html>`;
}

function examUnavailableResponse(examNumber, status = 404) {
  return new Response(renderExamUnavailable(examNumber), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60, stale-while-revalidate=60",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleExam(request, env, examNumber) {
  const url = new URL(request.url);
  const asset = await staticAsset(env, request, `/exams/${examNumber}/`);
  // Missing document or SPA-fallback body: never rewrite the home shell as an exam page.
  if (!asset.ok) return examUnavailableResponse(examNumber, asset.status === 404 ? 404 : asset.status);
  const body = await asset.text();
  if (!isExamDocumentHtml(body)) return examUnavailableResponse(examNumber, 404);
  const language = DOCUMENT_LANGS.has(url.searchParams.get("lang")) && url.searchParams.get("lang") !== "en"
    ? url.searchParams.get("lang") : null;
  const canonical = `https://cityscroll.org/exams/${examNumber}/${language ? `?lang=${encodeURIComponent(language)}` : ""}`;
  const document = new Response(body, { status: 200, headers: asset.headers });
  const response = rewrittenResponse(document, 200, "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400");
  // Node unit tests do not provide the Workers HTMLRewriter runtime.
  if (typeof HTMLRewriter === "undefined") {
    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers: response.headers })
      : response;
  }
  const transformed = new HTMLRewriter()
    .on('link[rel="canonical"]', { element(element) { element.setAttribute("href", canonical); } })
    .on('meta[property="og:url"]', { element(element) { element.setAttribute("content", canonical); } })
    .transform(response);
  if (request.method === "HEAD") return new Response(null, { status: 200, headers: transformed.headers });
  return transformed;
}

/**
 * Render /parcels/<bbl>/ from its materialized exact-BBL shard. Returns null
 * when the shard or the record is absent so the static document still serves.
 */
async function parcelSpineDocument(request, env, bbl, asOf) {
  const shardPath = parcelSpineShardPath(bbl);
  if (!shardPath) return null;
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const loadJson = async (path) => {
    try {
      const res = await staticAsset(env, snapshotRequest, path);
      return res?.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const record = resolveParcelSpineRecord(await loadJson(shardPath), bbl);
  if (!record) return null;
  const manifest = await loadJson(`${PARCEL_SPINE_DATA_ROOT}/manifest.json`);
  const view = buildParcelSpineView(record, { receipts: manifest?.receipts || null });
  if (!view) return null;
  try {
    const html = renderComposedObjectDocument(view, { asOf: asOf || null });
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  } catch {
    return null;
  }
}

async function handleComposedObject(request, env, pathname, canonicalPath, { asset: prepared = null } = {}) {
  const asset = prepared || await staticAsset(env, request, pathname);
  if (!asset.ok) return asset;
  const canonical = `https://cityscroll.org${canonicalPath}`;
  const externalReturn = externalReturnSpec(request.url, { env });
  const cacheHeader = externalReturn
    ? "private, max-age=60"
    : "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400";
  const response = rewrittenResponse(asset, 200, cacheHeader);
  // Node unit tests do not provide the Workers HTMLRewriter runtime.
  if (typeof HTMLRewriter === "undefined") {
    if (request.method === "HEAD") return new Response(null, { status: 200, headers: response.headers });
    if (!externalReturn) return response;
    const raw = await response.text();
    const rewritten = raw.replace(
      /<p class="([^"]*\bcivic-object-back\b[^"]*)"><a\b[^>]*>[\s\S]*?<\/a><\/p>/i,
      `<p class="$1 product-return"><a href="${esc(externalReturn.href)}" data-external-return="1">${esc(externalReturn.label)}</a></p>`,
    );
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(rewritten, { status: 200, headers });
  }
  let rewriter = new HTMLRewriter()
    .on('link[rel="canonical"]', { element(element) { element.setAttribute("href", canonical); } })
    .on('meta[property="og:url"]', { element(element) { element.setAttribute("content", canonical); } });
  if (externalReturn) {
    rewriter = rewriter
      .on('.civic-object-back', {
        element(element) {
          const cls = element.getAttribute("class") || "";
          if (!cls.includes("product-return")) element.setAttribute("class", `${cls} product-return`.trim());
        },
      })
      .on('.civic-object-back a', {
        element(element) {
          element.setAttribute("href", externalReturn.href);
          element.setAttribute("data-external-return", "1");
          element.setInnerContent(externalReturn.label);
        },
      });
  }
  const transformed = rewriter.transform(response);
  if (request.method === "HEAD") return new Response(null, { status: 200, headers: transformed.headers });
  return transformed;
}

/**
 * Preload hints for the Notice route's cold module chain.
 *
 * Without them the browser learns about each module only after the one that
 * imports it has arrived, so a graph this deep is fetched as a staircase of
 * round trips. Announcing the whole chain in the document turns that staircase
 * into one parallel fetch. The list is generated from the real import closure by
 * `tools/notice_cold_path.mjs`; nothing here is maintained by hand.
 */
export function renderNoticeModulePreloadHTML(modules = NOTICE_MODULE_PRELOADS) {
  return modules.map((path) => `<link rel="modulepreload" href="${esc(path)}">`).join("");
}

function noticeReportSource(id) {
  return {
    source_system: "city_record",
    source_record_id: id,
    source_url: `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}`,
  };
}

function noticeDocumentReportTarget(row, id, title) {
  if (!row || !id) return null;
  return buildCanonicalDocumentReportTarget({
    object_type: "notice",
    object_id: `notice:${id}`,
    canonical_url: `/notices/${encodeURIComponent(id)}`,
    object_label: title,
    source: noticeReportSource(id),
  });
}

function noticeRelationshipReportTarget(row, id, title, {
  semantic_key,
  relation_type,
  related_object_id,
  related_object_label,
  edge = null,
} = {}) {
  if (!row || !id) return null;
  return buildCanonicalDocumentRelationshipReportTarget({
    object_type: "notice",
    object_id: `notice:${id}`,
    canonical_url: `/notices/${encodeURIComponent(id)}`,
    object_label: title,
    semantic_key,
    relation_type,
    related_object_id,
    related_object_label,
    source: noticeReportSource(id),
    edge,
  });
}

export { noticeHeading };

export function renderEdgeNotice(row, id, meetingOutcome = null, mandateBacklinksLookup = null, options = {}) {
  const kind = row?.type_of_notice_description || row?.section_name || "Public record";
  const heading = noticeHeading(row, id);
  const title = heading.title;
  const titleTag = options.titleElement === "h1" ? "h1" : "h2";
  const agency = row?.agency_name || "Agency not listed";
  const source = `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}`;
  const projectContext = buildProjectContextView(options.projectContextMaterialization, { request_id: id }, {
    officialNotice: { href: source, label: "Official record" },
  });
  const projectContextHTML = renderProjectContextHtml(projectContext, { headingId: "notice-project-context-heading" });
  const noticeLifecycle = contractLifecycleForNotice(
    id,
    options.contractLifecycleMaterialization ?? null,
  );
  const paymentEvidenceHTML = renderProcurementPaymentEvidenceHtml(
    paymentEvidenceFromLifecycle(noticeLifecycle),
  );
  const browseLink = constellationLink({ href: "/browse/", label: "Browse public records", className: "act primary", escape: esc });
  const followingLink = constellationLink({ href: "/following/", label: "Follow public records", className: "act", escape: esc });
  const sourceLink = officialSourceLink({ href: source, label: "Official record", escape: esc });
  const identity = resolveAgencyIdentity(agency);
  const vendor = String(row?.vendor_name || "").trim();
  const objectProjection = projectNoticeSubjectLinks({ ...row, request_id: id }, {
    subjectsLookup: options.subjectsLookup || null,
  });
  const subjectLinks = Array.isArray(objectProjection.subjects) ? objectProjection.subjects : [];
  const projectedTarget = objectProjection.state === "matched"
    && objectProjection.target?.kind !== "notice"
    ? objectProjection.target
    : null;
  const subjectNeighbors = subjectLinks.length
    ? subjectLinks.map((subject) => ({
      edge_type: "related_record",
      relation_label: subject.continuation === "search"
        ? `identified ${subject.kind} search`
        : `identified ${subject.kind} object`,
      target_kind: subject.kind,
      target_id: subject.id,
      target_name: subject.label,
      href: subject.href,
      state: "matched",
      provenance: null,
    }))
    : projectedTarget ? [{
      edge_type: "related_record",
      relation_label: `identified ${projectedTarget.kind} object`,
      target_kind: projectedTarget.kind,
      target_id: projectedTarget.id,
      target_name: projectedTarget.label,
      href: projectedTarget.href,
      state: "matched",
      provenance: null,
    }] : [];
  const noticeSubjectLinksHTML = renderNoticeSubjectLinksHtml(subjectLinks, { escape: esc });
  // The notice page hands saving to the operator's product (the Save link in
  // the head); the browser-local pursuit note stays on /procurements/ only.
  const projectIdForNeighbors = String(row?.project_id || row?.project || row?.ulurp_number || "").trim();
  const projectNeighbor = /^[A-Za-z0-9][A-Za-z0-9_-]{2,24}$/.test(projectIdForNeighbors)
    ? {
      edge_type: "related_land_use_project",
      relation_label: "related land-use project",
      target_kind: "project",
      target_id: projectIdForNeighbors,
      target_name: row.project_name || projectIdForNeighbors,
      href: landProjectHref(projectIdForNeighbors),
      state: "matched",
      provenance: null,
    }
    : null;
  const boardEdgeForNeighbors = row ? communityBoardMeetingEdgeFromRow(row) : null;
  const boardIdForNeighbors = boardEdgeForNeighbors?.from?.replace(/^community-board:/, "")
    || row?.institution_refs?.board_ref?.replace(/^community-board:/, "")
    || row?.board_id;
  const represented = representedNoticeRelationships({
    agency: identity.matched
      ? { id: identity.canonical_id, name: agency }
      : (row ? { id: agency, name: agency } : null),
    vendor: vendor ? { id: vendor, name: vendor } : null,
    project: projectNeighbor
      ? { id: projectNeighbor.target_id, name: projectNeighbor.target_name }
      : null,
    communityBoard: boardEdgeForNeighbors && communityBoardMeetingEdgeAccepted(boardEdgeForNeighbors) && boardIdForNeighbors
      ? {
        id: boardIdForNeighbors,
        name: row.board_name || boardEdgeForNeighbors.board_name || boardIdForNeighbors,
      }
      : null,
    subjects: subjectLinks,
  });
  const noticeLocalConstellation = buildLocalConstellation({
    kind: "record",
    subject_ref: `notice:${id}`,
    subject_id: id,
    subject_name: title,
    source: null,
    provenance: null,
    neighbors: row ? filterNoticeConstellationNeighbors([
      ...subjectNeighbors,
      identity.matched ? {
        edge_type: "published_by_agency",
        relation_label: "published by agency",
        target_kind: "agency",
        target_id: identity.canonical_id,
        target_name: agency,
        href: `/agencies/${encodeURIComponent(identity.canonical_id)}/`,
        state: "matched",
        provenance: null,
      } : null,
      vendor ? {
        edge_type: "named_vendor",
        relation_label: "named vendor",
        target_kind: "vendor",
        target_id: vendor,
        target_name: vendor,
        href: entityHref({ ref: entityRouteRef("vendor", vendor), label: vendor }),
        state: "matched",
        provenance: null,
      } : null,
      projectNeighbor,
    ].filter(Boolean), represented) : [],
  });
  const noticeLocalConstellationHTML = renderNoticeEnrichmentRegion({
    region: "local-constellation",
    bodyHtml: renderLocalConstellationHTML(noticeLocalConstellation, {
      heading: "Nearby record connections",
      id: "notice-local-constellation-heading",
    }),
    escape: esc,
  });
  if (!row) {
    return `<div class="panel route-item" tabindex="-1" data-edge-rendered="notice-unavailable" data-notice-id="${esc(id)}">
      <p class="ftype">${esc(kind)}</p><${titleTag} class="rolename">${esc(title)}</${titleTag}>
      <p>Continue with related public records or check the official record.</p>
      ${noticeLocalConstellationHTML}
      <div class="actions">${browseLink}${followingLink}</div>
      <p>${sourceLink}</p>
    </div>`;
  }
  const documentReport = renderReportIssueAffordance(noticeDocumentReportTarget(row, id, title));
  const agencyReport = identity.matched
    ? renderReportIssueAffordance(noticeRelationshipReportTarget(row, id, title, {
      semantic_key: "agency",
      relation_type: "published_by_agency",
      related_object_id: `agency:id:${identity.canonical_id}`,
      related_object_label: agency,
    }), { label: "Report agency link" })
    : "";
  const vendorReport = vendor
    ? renderReportIssueAffordance(noticeRelationshipReportTarget(row, id, title, {
      semantic_key: "vendor",
      relation_type: "named_vendor",
      related_object_id: entityRouteRef("vendor", vendor),
      related_object_label: vendor,
    }), { label: "Report vendor link" })
    : "";
  const noticeSource = {
    kind: "notice",
    id: id,
    name: title,
    canonical_href: `/notices/${encodeURIComponent(id)}`,
  };
  const agencyLink = identity.matched
    ? renderEntityPivotLink({
      relation_label: "published by agency",
      target_kind: "agency",
      target_id: identity.canonical_id,
      target_name: agency,
      canonical_href: `/agencies/${encodeURIComponent(identity.canonical_id)}/`,
      source: noticeSource,
    }, { className: "notice-agency-link", escape: esc, showKind: true, showRelation: false })
    : esc(agency);
  const vendorLink = vendor
    ? renderEntityPivotLink({
      relation_label: "named vendor",
      target_kind: "vendor",
      target_id: vendor,
      target_name: vendor,
      link_confidence: "strong",
      canonical_href: entityHref({ ref: entityRouteRef("vendor", vendor), label: vendor }),
      source: noticeSource,
    }, { className: "notice-vendor-link", escape: esc, showKind: true, showRelation: false })
    : "";
  // The canonical lifecycle spine sits directly beneath the title, ahead of the
  // browser-local note, and only for a notice whose one contract is known.
  const noticeLifecycleSpineHtml = isLifecycleStageList(options.lifecycle?.lifecycle_stages)
    ? renderProcurementLifecycleSpineHtml({
      stages: options.lifecycle.lifecycle_stages,
      valueDelta: options.lifecycle.value_delta || null,
      signals: Array.isArray(options.lifecycle.contract_signals) ? options.lifecycle.contract_signals : null,
      idPrefix: "notice-lifecycle",
      entities: [
        // Typed names only: the linked entity pivots stay in the facts below.
        { type: "Agency", html: esc(agency) },
        vendor ? { type: "Vendor", html: esc(vendor) } : null,
      ].filter(Boolean),
    })
    : "";
  const noticeLifecycleHtml = noticeLifecycleSpineHtml
    ? `${lifecycleSpineAssetTags("/")}${noticeLifecycleSpineHtml}`
    : "";
  const attachmentUrl = !row.additional_description_1 ? firstNoticeAttachmentUrl(row) : null;
  const deadline = noticeDeadline(row.due_date, options.now);
  const referenceRowHtml = renderNoticeReferenceRowHtml({ row, id, reference: heading.reference, escape: esc });
  const facts = [
    ["Published", formatNoticeMoment(row.start_date) || row.start_date],
    ["Event", formatNoticeMoment(row.event_date) || row.event_date],
    ...(deadline ? [] : [["Responses due", formatNoticeMoment(row.due_date) || row.due_date]]),
    ["Category", row.category_description],
    ["Selection method", row.selection_method_description], ["Address", row.street_address_1],
  ].filter(([, value]) => value);
  const externalBridge = resolveProcurementBridge(options);
  const docDigest = options.procurementDocumentDigest ?? null;
  const bidDocsHtml = docDigest && Number.isInteger(docDigest.documents_read) && docDigest.documents_read > 0
    ? (() => {
      const files = `${docDigest.documents_read} ${docDigest.documents_read === 1 ? "file" : "files"}`;
      const pages = Number.isInteger(docDigest.pages_read) && docDigest.pages_read > 0
        ? `, ${docDigest.pages_read.toLocaleString("en-US")} pages`
        : "";
      const clauses = Number.isInteger(docDigest.facts_count) && docDigest.facts_count > 0
        ? `, ${docDigest.facts_count} ${docDigest.facts_count === 1 ? "clause" : "clauses"} extracted`
        : "";
      const docsHref = externalBridge?.noticeDocsHrefTemplate
        ? formatBridgeHref(externalBridge.noticeDocsHrefTemplate, { request_id: id })
        : "";
      const docsLink = docsHref && externalBridge?.noticeDocsLabel
        ? ` — <a href="${esc(docsHref)}">${esc(externalBridge.noticeDocsLabel)}</a>`
        : `<span data-external-bridge-slot="notice-docs" data-request-id="${esc(id)}"></span>`;
      return `<p class="notice-bid-docs" data-notice-bid-docs="1"><strong>Bid packet read:</strong> ${esc(`${files}${pages}${clauses}`)}${docsLink}</p>`;
    })()
    : "";
  const noticeTextHtml = row.additional_description_1
    ? renderNoticeTextHtml(row.additional_description_1, esc)
    : "";
  const civicTimeHistoryHTML = renderNoticeBitemporalHistory({
    notice: row,
    events: options.civicTime?.events || [],
    state: options.civicTime?.state || "ok",
  });
  // Public mandate backlinks only — empty lookup / unmatched notice → no section.
  const mandateBacklinksHTML = renderNoticeMandateBacklinksForId(mandateBacklinksLookup, id, { esc });
  const projectId = String(row.project_id || row.project || row.ulurp_number || "").trim();
  const projectReport = /^[A-Za-z0-9][A-Za-z0-9_-]{2,24}$/.test(projectId)
    ? renderReportIssueAffordance(noticeRelationshipReportTarget(row, id, title, {
      semantic_key: "project",
      relation_type: "related_land_use_project",
      related_object_id: `project:${projectId}`,
      related_object_label: row.project_name || projectId,
    }))
    : "";
  const projectPivot = /^[A-Za-z0-9][A-Za-z0-9_-]{2,24}$/.test(projectId)
    ? `<p class="notice-entity-pivot">${renderEntityPivotLink({
      relation_label: "related land-use project",
      target_kind: "project",
      target_id: projectId,
      target_name: row.project_name || projectId,
      canonical_href: landProjectHref(projectId),
      source: noticeSource,
    }, { className: "notice-project-link", escape: esc, showKind: true })}${projectReport ? ` ${projectReport}` : ""}</p>`
    : "";
  const boardEdge = communityBoardMeetingEdgeFromRow(row);
  const boardId = boardEdge?.from?.replace(/^community-board:/, "")
    || row.institution_refs?.board_ref?.replace(/^community-board:/, "")
    || row.board_id;
  const boardHref = boardEdge?.board_href || communityBoardPageHref(boardId);
  const boardName = row.board_name || boardEdge?.board_name
    || (boardId ? `Community Board ${boardId.replace(/^[a-z-]+-cb-/, "")}` : null);
  const boardReport = boardEdge && communityBoardMeetingEdgeAccepted(boardEdge) && boardHref && boardId
    ? renderReportIssueAffordance(noticeRelationshipReportTarget(row, id, title, {
      semantic_key: "community-board",
      relation_type: "hosted_by_community_board",
      related_object_id: `community-board:${boardId}`,
      related_object_label: boardName,
      edge: boardEdge,
    }))
    : "";
  const boardPivot = boardEdge && communityBoardMeetingEdgeAccepted(boardEdge) && boardHref
    ? `<p class="notice-entity-pivot">${renderEntityPivotLink({
      relation_label: "hosted by community board",
      target_kind: "community-board",
      target_id: boardId,
      target_name: boardName,
      canonical_href: boardHref,
      source: { kind: "meeting", id: row.meeting_id || `meeting:city_record:${id}`, name: title, canonical_href: `/notices/${encodeURIComponent(id)}` },
    }, { className: "notice-community-board-link", escape: esc, showKind: true })}${boardReport ? ` ${boardReport}` : ""}</p>`
    : "";
  const relatedObjectReport = projectedTarget
    && projectedTarget.id
    && `project:${projectedTarget.id}` !== `project:${projectId}`
    ? renderReportIssueAffordance(noticeRelationshipReportTarget(row, id, title, {
      semantic_key: "related_object",
      relation_type: "identified_canonical_object",
      related_object_id: projectedTarget.id,
      related_object_label: projectedTarget.label,
    }), { label: "Report related link" })
    : "";
  const noticeCanonicalHref = `https://cityscroll.org/notices/${encodeURIComponent(id)}`;
  const edgeEmailHref = `mailto:?subject=${encodeURIComponent(`City Record notice: ${title}`)}&body=${encodeURIComponent(`${noticeCanonicalHref}\n\nVia CityScroll — NYC’s public record, linked.`)}`;
  // The as-of research link moves from the page's exits into More tools.
  const edgeResearchHtml = (() => {
    const agencyPath = identity.matched
      ? `/agencies/${encodeURIComponent(identity.canonical_id)}/`
      : null;
    const publishedDay = String(row.start_date || "").match(/\d{4}-\d{2}-\d{2}/)?.[0] || null;
    return renderResearchNavigation(projectResearchTools({
      surface: "notice",
      // Never emit a bare #edge-provenance link without a real claimId.
      evidencePath: null,
      asOfSupported: Boolean(agencyPath && publishedDay),
      asOfPath: agencyPath,
      asOfDay: publishedDay,
    }));
  })();
  // Edge first paint is English; data-i18n lets the client retarget after hydrate.
  // Copy link and Print ride in the Cite or reproduce row as quiet controls.
  const edgeCiteRow = renderNoticeCiteRow({
    row,
    id,
    title,
    sourceHref: source,
    retrievedAt: options.retrievedAt || null,
    secondaryHtml: [
      `<button type="button" class="act mini cite-reproduce-secondary-control" data-object-copy="1" data-copy-url="${esc(noticeCanonicalHref)}">Copy link</button>`,
      `<button type="button" class="act mini cite-reproduce-secondary-control" data-object-print="1">Print / save PDF</button>`,
    ].join(""),
    escape: esc,
  });
  const edgeMoreTools = renderNoticeMoreToolsDisclosure({
    summary: noticeMoreToolsSummaryLabel((key) => (key === "more_tools" ? "More tools" : key)),
    bodyHtml: [
      `<a class="act" href="${esc(edgeEmailHref)}">Email</a>`,
      edgeResearchHtml,
    ].join(""),
    escape: esc,
  });
function noticeBackFallback(row, kind) {
  const haystack = `${row?.section_name || ""} ${row?.type_of_notice_description || ""} ${kind || ""}`.toLowerCase();
  if (/\b(?:rule|rulemaking|agency rules)\b/.test(haystack)) {
    return { href: "/browse/rules/", label: "Back to rules" };
  }
  if (/\b(?:hearing|meeting|public hearings)\b/.test(haystack)) {
    return { href: "/browse/meetings/", label: "Back to meetings" };
  }
  if (/\b(?:property|land use|zoning|ulurp|real estate|disposition)\b/.test(haystack)) {
    return { href: "/browse/zoning/", label: "Back to land & zoning" };
  }
  return { href: "/browse/contracts/?mode=award", label: "Back to contracts" };
}

  const typeLine = `${esc(kind)}${row.section_name && row.section_name !== kind ? ` · ${esc(row.section_name)}` : ""}`;
  const noticeBack = noticeBackFallback(row, kind);
  const partiesHtml = `<p class="notice-parties"><span class="notice-party" lang="en" dir="ltr">${agencyLink}</span>${vendorLink ? `<span class="notice-party" lang="en" dir="ltr">${vendorLink}</span>` : ""}</p>`;
  return `<div class="notice-edge" data-edge-rendered="notice" data-notice-id="${esc(id)}">
    ${renderDocumentContextBack({
      fallbackHref: noticeBack.href,
      fallbackLabel: noticeBack.label,
      currentHref: options.currentHref,
      extraClass: "edge-notice-back",
      externalBridge: options.externalBridge,
      env: options.env,
    })}
    <article class="panel route-item" tabindex="-1">
      ${renderNoticeHeadHtml({
        row,
        id,
        kindLine: typeLine,
        titleHtml: esc(title),
        titleTag,
        titleAttrs: heading.raw_title && heading.raw_title !== title ? ` data-raw-title="${esc(heading.raw_title)}"` : "",
        deadline,
        sourceHref: source,
        bridgeOptions: { externalBridge, env: options.env },
        escape: esc,
      })}
      ${bidDocsHtml}
      ${noticeLifecycleHtml}
      ${noticeSubjectLinksHTML}
      ${partiesHtml}
      ${projectPivot}
      ${boardPivot}
      <dl class="glance" data-notice-primary-facts="1">${facts.map(([label, value]) => `<dt>${esc(label)}</dt><dd lang="en" dir="ltr">${esc(value)}</dd>`).join("")}</dl>
      ${civicTimeHistoryHTML}
      ${renderNoticeEnrichmentRegion({ region: "project-context", bodyHtml: projectContextHTML, escape: esc })}
      ${renderNoticeEnrichmentRegion({ region: "payment-evidence", bodyHtml: paymentEvidenceHTML, escape: esc })}
      ${attachmentUrl ? `<p class="notice-attachment-fallback">The official notice content is in an attachment: <a href="${esc(attachmentUrl)}" target="_blank" rel="noopener noreferrer">Read the attachment</a>.</p>` : ""}
      ${noticeTextHtml ? `<section class="notice-text scope" aria-labelledby="notice-text-heading" lang="en" dir="ltr"><h2 id="notice-text-heading">Notice text</h2>${noticeTextHtml}</section>` : ""}
      ${referenceRowHtml}
      ${renderNoticeEnrichmentRegion({ region: "mandate-backlinks", bodyHtml: mandateBacklinksHTML, escape: esc })}
      ${noticeLocalConstellationHTML}
      ${renderNoticeEnrichmentRegion({ region: "meeting-outcomes", bodyHtml: renderMeetingOutcomesFirstPaint(meetingOutcome, id), escape: esc })}
      ${renderNoticeFootHtml(`${noticeConnectedRecordsHtml({ request_id: id, reviewed_links: options.reviewedLinks || null })}<div class="actions notice-report-actions" data-notice-report-actions="1">${agencyReport}${vendorReport}${documentReport}${relatedObjectReport}</div>${edgeCiteRow}${edgeMoreTools}`)}
    </article>
  </div>`;
}

/** The directory document is a static file. Attach the collector when that file does not. */
async function agencyDirectoryDocument(request, env) {
  const snapshot = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const asset = await staticAsset(env, snapshot, "/agencies/");
  if (!asset.ok || request.method === "HEAD") {
    return request.method === "HEAD"
      ? new Response(null, { status: asset.status, headers: asset.headers })
      : asset;
  }
  const html = await asset.text();
  if (html.includes("analytics.js")) return new Response(html, { status: asset.status, headers: asset.headers });
  const headers = new Headers(asset.headers);
  headers.delete("content-length");
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(attachDocumentCollector(html), { status: asset.status, headers });
}

export function attachDocumentCollector(html) {
  const tag = '<script type="module" src="/analytics.js?v=1.4.0"></script>';
  return html.includes("</body>") ? html.replace("</body>", `${tag}</body>`) : `${html}${tag}`;
}

function assetRequest(request, pathname) {
  const url = new URL(request.url);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return new Request(url, request);
}

/**
 * Cloudflare Pages answers a path the deployment does not hold with the HTML
 * app shell and status 200. For a JSON dataset that is a miss, not a document.
 */
function isMissingDataAsset(response, pathname) {
  if (response.status === 404) return true;
  return response.status === 200
    && /\.json$/i.test(pathname)
    && /\btext\/html\b/i.test(response.headers?.get?.("content-type") || "");
}

async function staticAsset(env, request, pathname) {
  const response = await env.ASSETS.fetch(assetRequest(request, pathname));
  if (
    typeof pathname === "string"
    && pathname.startsWith("/data/")
    && isMissingDataAsset(response, pathname)
    && (
      typeof env?.DATA_PLANE_FETCH === "function"
      || env?.CF_PAGES === "1"
      || env?.PROCUREMENT_GROUP_READS === "true"
      || Boolean(request?.headers?.has?.("cf-ray"))
    )
  ) {
    const origin = env?.DATA_PLANE_ORIGIN || SHARED_MEETING_DATA_ORIGIN;
    const fetchImpl = typeof env?.DATA_PLANE_FETCH === "function"
      ? env.DATA_PLANE_FETCH
      : (...args) => fetch(...args);
    try {
      const r2Response = await fetchImpl(new URL(pathname, origin).toString(), {
        headers: { Accept: "application/json" },
        cf: { cacheTtl: 300, cacheEverything: true },
      });
      if (r2Response?.ok) return r2Response;
    } catch {
      // Fall through to the original miss when the data plane is unreachable.
    }
  }
  // Never hand a caller the app shell as if it were the dataset it asked for.
  if (
    response.status === 200
    && typeof pathname === "string"
    && pathname.startsWith("/data/")
    && isMissingDataAsset(response, pathname)
  ) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return response;
}

async function procurementObjectFromAsset(env, request, id) {
  const manifestRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const manifestResponse = await staticAsset(env, manifestRequest, "/data/shared_procurement_read_model.json");
  if (!manifestResponse.ok) return null;
  try {
    const manifest = await manifestResponse.json();
    if (Array.isArray(manifest?.rows)) {
      const object = manifest.rows.find((row) => row?.procurement_id === id);
      return object ? {
        object,
        observations: manifest.observations,
        sources: manifest.sources, lookupReceipt: object.procurement_source_lookup_receipt || null,
        generated_at: manifest.generated_at,
      } : null;
    }
    const relativeShardPath = procurementShardPathForId(manifest, id);
    if (!relativeShardPath) return null;
    const shardResponse = await staticAsset(env, manifestRequest, `/data/${relativeShardPath}`);
    if (!shardResponse.ok) return null;
    const shard = await shardResponse.json();
    const object = Array.isArray(shard?.rows)
      ? shard.rows.find((row) => row?.procurement_id === id)
      : null;
    return object ? {
      object,
      observations: shard.observations,
      sources: manifest.sources, lookupReceipt: object.procurement_source_lookup_receipt || null,
      generated_at: manifest.generated_at,
    } : null;
  } catch {
    return null;
  }
}

/**
 * Read one procurement record for a request. With group reads on, the request
 * selects one immutable release group (its mutable head resolves once), reads
 * the manifest and the shard from that group, and reports the group id. When
 * no group is eligible the committed copy this deployment ships answers, which
 * is the existing behavior and its existing unavailable state. Neither path
 * contacts a publisher.
 */
async function procurementObjectForRequest(env, request, id) {
  if (!procurementGroupReadsEnabled(env)) return procurementObjectFromAsset(env, request, id);
  try {
    const { group_id: groupId, value } = await withProcurementGroup({
      transport: env.PROCUREMENT_GROUP_TRANSPORT || createHttpGroupTransport(),
      // determinism-lint: allow clock the request instant bounds how old a selected group's vintage may be; this runs per request at the edge, never at build time.
      now: () => Date.now(),
    }, (group) => readProcurementObject(group, id));
    return value ? { ...value, group_id: groupId } : null;
  } catch (error) {
    if (error instanceof ProcurementGroupError && error.code === "no_eligible_group") {
      return procurementObjectFromAsset(env, request, id);
    }
    throw error;
  }
}

function rewrittenResponse(asset, status, cacheControl) {
  const headers = new Headers(asset.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  headers.delete("Location");
  headers.set("Cache-Control", cacheControl);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(asset.body, { status, headers });
}

async function noticeRow(id, readModelOrigin = NOTICE_READ_MODEL) {
  // Ordinary document reads use the Worker/D1 projection. Socrata remains an exceptional
  // degradation path for an older id or an unavailable/partial mirror.
  //
  // The record endpoint keeps the only edge cache on this path, and the platform
  // reports its outcome back on `cf-cache-status`. That outcome is carried out of
  // here so the response can say whether it waited on a cache that did not answer;
  // an absent status stays `unknown` rather than being read as any of the four
  // measured outcomes.
  try {
    const readModel = new URL(readModelOrigin);
    readModel.searchParams.set("id", id);
    const response = await fetch(readModel, {
      headers: { Accept: "application/json" },
      cf: { cacheTtl: 86400, cacheEverything: true },
    });
    const cacheOutcome = noticeEdgeCacheOutcome(response.headers?.get?.("cf-cache-status"));
    if (response.ok) {
      const payload = await response.json();
      return {
        row: payload?.row || null,
        civic_time: payload?.civic_time || null,
        // When the notice mirror took this row from the City Record; the
        // citation states it. The public-source fallback below has none.
        retrieved_at: typeof payload?.generated_at === "string" ? payload.generated_at : null,
        cache_outcome: cacheOutcome,
        // The same record response may carry the lifecycle of the one contract
        // this notice belongs to; an older API simply omits it.
        lifecycle: isLifecycleStageList(payload?.lifecycle_stages) ? {
          procurement_id: payload.procurement_id || null,
          lifecycle_stages: payload.lifecycle_stages,
          value_delta: payload.value_delta || null,
          ...(Array.isArray(payload.contract_signals) ? { contract_signals: payload.contract_signals } : {}),
        } : null,
      };
    }
    if (response.status === 404) return { row: null, civic_time: null, cache_outcome: cacheOutcome };
  } catch (_error) {
    // Fall through to the public-source degradation path.
  }
  const url = new URL(CITY_RECORD_SODA);
  url.searchParams.set("$select", NOTICE_FIELDS);
  url.searchParams.set("$where", `request_id='${id}'`);
  url.searchParams.set("$limit", "1");
  const response = await fetch(url, { headers: { Accept: "application/json" }, cf: { cacheTtl: 300, cacheEverything: true } });
  if (!response.ok) throw new Error(`City Record HTTP ${response.status}`);
  const cacheOutcome = noticeEdgeCacheOutcome(response.headers?.get?.("cf-cache-status"));
  const rows = await response.json();
  return Array.isArray(rows)
    ? { row: rows[0] || null, civic_time: null, cache_outcome: cacheOutcome }
    : { row: null, civic_time: null, cache_outcome: cacheOutcome };
}

function rulemakingUnavailableResponse() {
  return new Response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Rulemaking not found · CityScroll</title></head><body><main><h1>Rulemaking not found</h1><p><a href=\"/browse/rules/\">Browse Rules</a></p></main></body></html>", {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
}

async function handleRulemaking(request, encodedId) {
  let id;
  try { id = decodeURIComponent(encodedId); } catch { return rulemakingUnavailableResponse(); }
  let object = null;
  try {
    const response = await fetch(RULES_READ_MODEL, {
      headers: { Accept: "application/json" },
      cf: { cacheTtl: 900, cacheEverything: true },
    });
    if (response.ok) {
      const payload = await response.json();
      object = Array.isArray(payload?.rulemakings)
        ? payload.rulemakings.find((row) => row?.rulemaking_id === id) || null
        // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; rulemakingObjectForId() itself stays a pure function of its arguments.
        : rulemakingObjectForId(payload?.rules || [], id, { now: new Date().toISOString().slice(0, 10) });
      // A materialized object is authoritative; this fallback only supports a
      // young API snapshot while the v8 view rolls out.
      if (!object && Array.isArray(payload?.rules)) {
        // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; buildRulemakingObjects() itself stays a pure function of its arguments.
        object = buildRulemakingObjects(payload.rules, { now: new Date().toISOString().slice(0, 10) })
          .find((row) => row.rulemaking_id === id) || null;
      }
    }
  } catch (_error) {
    object = null;
  }
  if (!object) return rulemakingUnavailableResponse();
  const html = renderRulemakingDocument(object, { currentHref: request.url });
  if (!html) return rulemakingUnavailableResponse();
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD" ? new Response(null, { status: 200, headers }) : new Response(html, { status: 200, headers });
}

function agendaItemUnavailableResponse() {
  return new Response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Agenda item not found · CityScroll</title></head><body><main><h1>Agenda item not found</h1><p><a href=\"/browse/rules/\">Browse Rules</a></p></main></body></html>", {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
}

async function handleRegulatoryAgendaItem(request, encodedId) {
  let id;
  try { id = decodeURIComponent(encodedId); } catch { return agendaItemUnavailableResponse(); }
  const item = (regulatoryAgenda?.agenda_items || []).find((row) => row?.id === id) || null;
  const html = renderRegulatoryAgendaDocument(item, { currentHref: request.url });
  if (!html) return agendaItemUnavailableResponse();
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD" ? new Response(null, { status: 200, headers }) : new Response(html, { status: 200, headers });
}

// A contract number as people copy it from a notice or a contract portal
// (CT1025..., A37703, 20211201861). It is only ever tried as the tail of an
// exact canonical contract id, so a miss stays a 404.
const SHORT_CONTRACT_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$/;

async function handleProcurement(request, env, encodedId) {
  let id;
  try { id = decodeURIComponent(encodedId); } catch { return new Response("Invalid procurement link", { status: 400 }); }
  let html = null;
  let result = await procurementObjectForRequest(env, request, id);
  // A short contract number (what a person copies from a notice or a contract
  // portal) is not the canonical id. When it names exactly one retained
  // contract, answer with a permanent redirect to that contract's canonical
  // address so a shared short link never dead-ends.
  if (!result && SHORT_CONTRACT_NUMBER.test(id)) {
    let canonicalId = `procurement:contract:${id}`;
    let canonical = await procurementObjectForRequest(env, request, canonicalId);
    if (!canonical && id !== id.toUpperCase()) {
      canonicalId = `procurement:contract:${id.toUpperCase()}`;
      canonical = await procurementObjectForRequest(env, request, canonicalId);
    }
    if (canonical?.object?.procurement_id === canonicalId) {
      const target = new URL(request.url);
      target.pathname = procurementCanonicalHref(canonical.object);
      return new Response(null, {
        status: 301,
        headers: {
          Location: `${target.pathname}${target.search}`,
          "Cache-Control": "public, max-age=3600, s-maxage=86400",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  }
  if (result) {
    html = renderProcurementDocument(result.object, result.observations, {
      currentHref: request.url,
      projectContextMaterialization: procurementProjectContextMaterialization,
      sourceStatus: result.sources, lookupReceipt: result.lookupReceipt,
      // determinism-lint: allow clock the request day for the served procurement document's opportunity-month past/current/future states; this handler renders per request, never at build time.
      today: new Date().toISOString().slice(0, 10),
      env,
    });
  }
  if (!html) {
    return new Response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Procurement not found · CityScroll</title></head><body><main><h1>Procurement not found</h1><p><a href=\"/browse/contracts/\">Browse contracts</a></p></main></body></html>", {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
    });
  }
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    // A document chosen from a release group re-resolves the head soon, so a newly
    // promoted compatible group reaches residents without a deployment.
    "Cache-Control": result.group_id
      ? "public, max-age=60, s-maxage=300, stale-while-revalidate=3600"
      : "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
    ...(result.group_id ? { "X-Procurement-Data-Group": result.group_id } : {}),
  };
  return request.method === "HEAD" ? new Response(null, { status: 200, headers }) : new Response(html, { status: 200, headers });
}

export function renderNoticeDocument({ title, canonical, id, bodyHtml }) {
  return gateNodePageRender(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · CityScroll</title>
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="${esc(`${title} · CityScroll`)}">
<meta property="og:url" content="${esc(canonical)}">
${renderCivicDocumentAssets("/")}
<script type="module" src="/report_issue.mjs"></script>
<script type="module" src="/cite_or_reproduce_client.mjs"></script></head>
<body class="notice-route">
<a class="skip" href="#main">Skip to content</a>
<div id="notice-route-chrome">${renderCivicDocumentMast({ current: "browse", surfaceClass: "notice-document-mast" })}</div>
<main id="main" class="node-document" tabindex="-1" data-civic-object-kind="notice" data-notice-id="${esc(id)}">
<div id="noticeview">${bodyHtml}</div>
</main>
${renderNodeFooter({})}
<script type="module" src="/analytics.js?v=1.4.0"></script>
<script>
(() => {
  const root = document.getElementById("noticeview");
  if (!root) return;
  root.addEventListener("click", async (event) => {
    const copyBtn = event.target.closest?.("[data-object-copy]");
    if (copyBtn) {
      const target = copyBtn.getAttribute("data-copy-url") || location.href;
      const orig = copyBtn.textContent;
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(target);
          copied = true;
        }
      } catch {}
      if (!copied) {
        let textarea = null;
        try {
          textarea = document.createElement("textarea");
          textarea.value = target;
          textarea.style.position = "fixed";
          textarea.style.opacity = "0";
          document.body.append(textarea);
          textarea.select();
          copied = document.execCommand("copy") === true;
        } catch {} finally {
          textarea?.remove();
        }
      }
      copyBtn.setAttribute("aria-live", "polite");
      copyBtn.textContent = copied ? "Copied" : "Copy failed";
      setTimeout(() => { copyBtn.textContent = orig; }, 1500);
      return;
    }
    if (event.target.closest?.("[data-object-print]")) window.print();
  });
})();
</script>
</body></html>`);
}

async function handleNotice(request, env, id) {
  const documentStartedAt = noticeEdgeInstant();
  // The record read depends on nothing the resident reads produce, so it is
  // started alongside them rather than queued behind them. Its rejection is
  // captured here so a failing record read still reaches the unavailable
  // terminal instead of rejecting the resident reads with it.
  let recordSettledAt = null;
  const recordRead = noticeRow(id, env?.NOTICE_READ_MODEL || NOTICE_READ_MODEL).then(
    (result) => { recordSettledAt = noticeEdgeInstant(); return { ok: true, result }; },
    () => { recordSettledAt = noticeEdgeInstant(); return { ok: false, result: null }; },
  );
  const [meetingSnapshotResponse, mandateBacklinksResponse, subjectsLookupResponse, procurementDocumentsResponse] = await Promise.all([
    staticAsset(env, request, "/data/meeting_outcomes_snapshot.json"),
    staticAsset(env, request, "/data/notice_mandate_backlinks_lookup.json"),
    staticAsset(env, request, "/data/notice_procurement_subjects_lookup.json"),
    staticAsset(env, request, "/data/procurement_documents.json"),
  ]);
  const assetsSettledAt = noticeEdgeInstant();
  let meetingOutcome = null;
  try {
    const snapshot = meetingSnapshotResponse.ok ? await meetingSnapshotResponse.json() : null;
    const record = snapshot?.by_notice?.[id] || null;
    meetingOutcome = record && snapshot?.freshness?.state === "stale"
      ? { ...record, freshness: snapshot.freshness, snapshot_generated_at: snapshot.generated_at }
      : record;
  } catch (_error) {
    meetingOutcome = null;
  }
  let mandateBacklinksLookup = null;
  try {
    mandateBacklinksLookup = mandateBacklinksResponse.ok
      ? await mandateBacklinksResponse.json()
      : null;
  } catch (_error) {
    mandateBacklinksLookup = null;
  }
  let subjectsLookup = null;
  try {
    subjectsLookup = subjectsLookupResponse.ok ? await subjectsLookupResponse.json() : null;
  } catch (_error) {
    subjectsLookup = null;
  }
  let procurementDocumentsManifest = null;
  try {
    procurementDocumentsManifest = procurementDocumentsResponse.ok
      ? await procurementDocumentsResponse.json()
      : null;
  } catch (_error) {
    procurementDocumentsManifest = null;
  }
  const record = await recordRead;
  const row = record.ok ? record.result?.row || null : null;
  const civicTime = record.ok ? record.result?.civic_time || null : null;
  const retrievedAt = record.ok ? record.result?.retrieved_at || null : null;
  const noticeLifecycle = record.ok ? record.result?.lifecycle || null : null;
  const upstreamFailed = !record.ok;
  const status = upstreamFailed ? 503 : row ? 200 : 404;
  const title = noticeHeading(row, id).title;
  const canonical = `https://cityscroll.org/notices/${encodeURIComponent(id)}`;
  // A response deadline is read against today in Eastern time, so a notice that
  // is still accepting responses is kept for minutes, not a day.
  // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; renderEdgeNotice() itself stays a pure function of its arguments.
  const now = new Date();
  const openDeadline = status === 200 && noticeDeadline(row?.due_date, now)?.state === "open";
  const cacheControl = openDeadline
    ? "public, max-age=60, s-maxage=900, stale-while-revalidate=900, stale-if-error=604800"
    : status === 200
    ? "public, max-age=60, s-maxage=86400, stale-while-revalidate=604800, stale-if-error=604800"
    : "public, max-age=60, s-maxage=60, stale-while-revalidate=60, stale-if-error=60";
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    // How this response was produced, in the closed vocabulary
    // `site/notice_edge_response.mjs` owns: durations and cache outcomes only,
    // never the record or the reader. The edge clock advances on subrequest
    // boundaries, so these durations measure waiting, not isolate work.
    "Server-Timing": noticeEdgeTimingHeader({
      documentMs: noticeEdgeInstant() - documentStartedAt,
      recordMs: recordSettledAt === null ? null : recordSettledAt - documentStartedAt,
      assetsMs: assetsSettledAt - documentStartedAt,
      recordCacheOutcome: record.result?.cache_outcome || "unknown",
    }),
  };
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const html = renderNoticeDocument({
    title,
    canonical,
    id,
    bodyHtml: renderEdgeNotice(row, id, meetingOutcome, mandateBacklinksLookup, {
      currentHref: request.url,
      titleElement: "h1",
      now,
      civicTime,
      retrievedAt,
      lifecycle: noticeLifecycle,
      projectContextMaterialization: procurementProjectContextMaterialization,
      contractLifecycleMaterialization: procurementContractLifecycleMaterialization,
      subjectsLookup,
      procurementDocumentDigest: procurementDocumentsManifest?.subject_digests?.[`notice:${id}`] || null,
      env,
    }),
  });
  return new Response(html, { status, headers });
}

async function handleMandate(request, env, id) {
  const [lookupResponse, backlinksResponse, conformanceResponse] = await Promise.all([
    staticAsset(env, request, "/data/agency_obligations_lookup.json"),
    staticAsset(env, request, "/data/notice_mandate_backlinks_lookup.json"),
    staticAsset(env, request, "/data/process_conformance_lookup.json"),
  ]);
  let lookup = null;
  let backlinks = null;
  let conformance = null;
  try { lookup = lookupResponse.ok ? await lookupResponse.json() : null; } catch (_error) { lookup = null; }
  try { backlinks = backlinksResponse.ok ? await backlinksResponse.json() : null; } catch (_error) { backlinks = null; }
  try { conformance = conformanceResponse.ok ? await conformanceResponse.json() : null; } catch (_error) { conformance = null; }
  const row = findMandateById(lookup, id);
  const html = row ? renderMandateDocument(row, {
    noticeEvidence: noticeEvidenceForMandate(backlinks, id),
    relatedEdges: relatedCivicEdgesForMandate(conformance, id),
    provisionJoin: joinMandateToProvisions(row, { lookupProvision: lookupAdminCodeCitation }),
  }) : "";
  if (!html) {
    return new Response(
      "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Mandate not found · CityScroll</title></head><body><main><h1>Mandate not found</h1><p><a href=\"/browse/\">Browse civic records</a></p></main></body></html>",
      {
        status: 404,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=60",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD"
    ? new Response(null, { status: 200, headers })
    : new Response(html, { status: 200, headers });
}

function browseAssetPath(facet, pathname) {
  const requested = String(pathname || "").replace(/\/+$/, "");
  if (facet === "contracts" && requested === "/browse/contracts") return "/browse/contracts/";
  return facet === "contracts" ? "/browse/" : `/browse/${facet}/`;
}

function hasBrowseFilters(url) {
  return [...url.searchParams].some(([key]) => key !== "lang");
}

/**
 * /browse/contracts/ is a server-rendered projection of one Contracts read, not
 * the browser application shell: Open RFPs from the committed open-solicitation
 * snapshot, Recent awards from `contracts.browse@1`. The same result is served
 * as semantic XML for `?format=xml` or an explicit XML Accept header.
 */
async function handleContractsPage(request, env, url) {
  const state = parseContractsQuery(url.searchParams);
  // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; the page module stays a pure function of its arguments.
  const clock = new Date();
  const data = await loadContractsPage(state, {
    env,
    readAsset: (path) => staticAsset(env, request, path),
    clock,
  });
  const unavailable = data.result.availability === "unavailable";
  const status = unavailable ? 503 : 200;
  const cacheControl = unavailable ? "no-store" : "public, max-age=120, s-maxage=300, stale-while-revalidate=3600";
  const xml = wantsSemanticXml(request);
  const headers = {
    "Content-Type": xml ? "application/xml; charset=utf-8" : "text/html; charset=utf-8",
    "Cache-Control": cacheControl,
    Vary: "Accept",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const body = xml
    ? renderContractsCapabilityXml(data.result, { state })
    : renderContractsCapabilityPage(data.result, {
      state,
      now: clock,
      options: data.options,
      externalReturn: externalReturnSpec(url.href, { env }),
      externalBridge: resolveProcurementBridge({ env }),
    });
  return new Response(body, { status, headers });
}

/**
 * One response for a capability document: the HTML page, or its semantic XML view
 * for `?format=xml` or an explicit XML Accept header. Both render the same result.
 */
function capabilityDocumentResponse(request, url, result, { html, xml }, env = null) {
  const unavailable = result.availability === "unavailable";
  const status = unavailable ? 503 : 200;
  const wantsXml = wantsSemanticXml(request);
  const headers = {
    "Content-Type": wantsXml ? "application/xml; charset=utf-8" : "text/html; charset=utf-8",
    "Cache-Control": unavailable ? "no-store" : "public, max-age=120, s-maxage=300, stale-while-revalidate=3600",
    Vary: "Accept",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const externalBridge = resolveProcurementBridge({ env });
  const externalReturn = externalReturnSpec(url.href, { externalBridge });
  return new Response(wantsXml ? xml() : html({ externalReturn, externalBridge }), { status, headers });
}

/**
 * /browse/rules/ is a server-rendered projection of one `rules.browse@1` read
 * over the committed Rules read model, not the browser application shell.
 */
async function handleRulesPage(request, env, url) {
  const parsed = parseRulesQuery(url.searchParams);
  const { state, result } = await loadRulesPage(parsed, { readAsset: (path) => staticAsset(env, request, path) });
  return capabilityDocumentResponse(request, url, result, {
    html: (extra) => renderRulesCapabilityPage(result, { state, ...extra }),
    xml: () => renderRulesCapabilityXml(result, { state }),
  }, env);
}

/**
 * /browse/exams/ is a server-rendered projection of one `exams.browse@1` read
 * over the committed staffing-exams read model, not the browser application shell.
 */
async function handleExamsPage(request, env, url) {
  const parsed = parseExamsQuery(url.searchParams);
  const { state, result } = await loadExamsPage(parsed, {
    readAsset: (path) => staticAsset(env, request, path),
    // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; the page module stays a pure function of its arguments.
    clock: new Date(),
  });
  return capabilityDocumentResponse(request, url, result, {
    html: (extra) => renderExamsCapabilityPage(result, { state, ...extra }),
    xml: () => renderExamsCapabilityXml(result, { state }),
  }, env);
}

/**
 * /browse/meetings/ is a server-rendered projection of one `meetings.browse@1`
 * read over the committed shared meeting read model: 25 meetings, what is next
 * first. The committed BSA calendar's sessions, which the published model is
 * built without, are appended so the list holds every meeting the earlier
 * document did.
 */
async function handleMeetingsPage(request, env, url) {
  const page = await import("./meetings_capability_page.mjs");
  const state = page.parseMeetingsQuery(url.searchParams);
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  let model = null;
  try {
    const { loadSharedMeetingReadModelFromAssets } = await import("./shared_meeting_edge_load.mjs");
    model = await loadSharedMeetingReadModelFromAssets(staticAsset, env, snapshotRequest);
  } catch (_error) {
    model = null;
  }
  try {
    const bsa = await staticAsset(env, snapshotRequest, "/data/bsa_calendar.json");
    if (bsa.ok) model = page.withBsaSessions(model, await bsa.json());
  } catch (_error) {
    // The list stands on the published model alone.
  }
  const { result, expiredCursor } = page.buildMeetingsResult(model, state, {
    // determinism-lint: allow clock the edge worker is the boundary that reads the live NYC day so "Upcoming first" never opens on past meetings when the read model snapshot is a day or two old; the capability module stays a pure function of its arguments.
    today: page.meetingsCurrentNycDay(new Date()),
  });
  return capabilityDocumentResponse(request, url, result, {
    html: (extra) => page.renderMeetingsCapabilityPage(result, { state, expiredCursor, ...extra }),
    xml: () => page.renderMeetingsCapabilityXml(result, { state }),
  }, env);
}

/**
 * /browse/ is a server-rendered directory: every record family with its links,
 * and a count for each family read through the capability its own collection
 * page runs. A search that handed off to Browse keeps its words in the box.
 */
async function handleBrowseDirectory(request, env, url) {
  const page = await import("./browse_capability_page.mjs");
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const directory = await page.loadBrowseDirectory({
    env,
    readAsset: (path) => staticAsset(env, snapshotRequest, path),
    // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; the page module stays a pure function of its arguments.
    clock: new Date(),
    loadMeetingsModel: async () => {
      try {
        const { loadSharedMeetingReadModelFromAssets } = await import("./shared_meeting_edge_load.mjs");
        return await loadSharedMeetingReadModelFromAssets(staticAsset, env, snapshotRequest);
      } catch (_error) {
        return null;
      }
    },
  });
  const query = url.searchParams.get("q") || url.searchParams.get("walk_query") || "";
  return capabilityDocumentResponse(request, url, directory, {
    html: (extra) => page.renderBrowseCapabilityPage(directory, { query, ...extra }),
    xml: () => page.renderBrowseCapabilityXml(directory),
  }, env);
}

/**
 * Path families whose documents are all projected at the edge. A path in one
 * of them that no handler answered must not reach the static host, whose
 * fallback for an unknown path is the browser application shell.
 */
export const RETIRED_FALLBACK_FAMILIES = Object.freeze([
  Object.freeze({ prefix: "/browse/", label: "Browse", href: "/browse/" }),
  Object.freeze({ prefix: "/notices/", label: "Search records", href: "/search/" }),
  Object.freeze({ prefix: "/procurements/", label: "Browse contracts", href: "/browse/contracts/" }),
  Object.freeze({ prefix: "/vendors/", label: "Browse vendors", href: "/vendors/" }),
]);

/**
 * The answer for a retired-family path no handler matched: a copied
 * `index.html` address redirects to its document, anything else is a plain
 * not-found page that links back to the family's collection. Null for paths
 * outside the retired families.
 */
export function retiredFallbackResponse(request, url) {
  const family = RETIRED_FALLBACK_FAMILIES.find((entry) => url.pathname === entry.prefix.slice(0, -1) || url.pathname.startsWith(entry.prefix));
  if (!family) return null;
  if (/\/index\.html?$/i.test(url.pathname)) {
    const target = new URL(url);
    target.pathname = url.pathname.replace(/index\.html?$/i, "");
    return Response.redirect(target.toString(), 301);
  }
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found · CityScroll</title></head><body><main><h1>Page not found</h1><p>CityScroll has no page at this address.</p><p><a href="${family.href}">${family.label}</a></p></main></body></html>`;
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=60, s-maxage=60",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD" ? new Response(null, { status: 404, headers }) : new Response(body, { status: 404, headers });
}

async function handlePeoplePage(request, env, url) {
  const { loadPeoplePage, parsePeopleQuery, renderPeopleCapabilityPage, renderPeopleCapabilityXml } = await import("./people_capability_page.mjs");
  const parsed = parsePeopleQuery(url.searchParams);
  const { state, result, kindCounts, generatedAt } = await loadPeoplePage(parsed, {
    readAsset: (path) => staticAsset(env, request, path),
  });
  return capabilityDocumentResponse(request, url, result, {
    html: ({ externalReturn, externalBridge }) => renderPeopleCapabilityPage(result, {
      state,
      kindCounts,
      generatedAt,
      externalReturn,
      externalBridge,
    }),
    xml: () => renderPeopleCapabilityXml(result, { state }),
  }, env);
}

async function handleLandPage(request, env, url) {
  const { loadLandPage, parseLandQuery, renderLandCapabilityPage, renderLandCapabilityXml } = await import("./land_capability_page.mjs");
  const parsed = parseLandQuery(url.searchParams);
  const { state, result, statusCounts } = await loadLandPage(parsed, {
    readAsset: (path) => staticAsset(env, request, path),
    readSteps: () => storedLandAnswer(LAND_STEPS_READ_MODEL, 900),
  });
  return capabilityDocumentResponse(request, url, result, {
    html: ({ externalReturn, externalBridge }) => renderLandCapabilityPage(result, {
      state,
      statusCounts,
      externalReturn,
      externalBridge,
    }),
    xml: () => renderLandCapabilityXml(result, { state }),
  }, env);
}

async function handlePropertyPage(request, env, url) {
  const page = await import("./property_capability_page.mjs");
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const { state, result } = await page.loadPropertyPage(page.parsePropertyQuery(url.searchParams), {
    readAsset: (path) => staticAsset(env, snapshotRequest, path),
  });
  return capabilityDocumentResponse(request, url, result, {
    html: (extra) => page.renderPropertyCapabilityPage(result, { state, ...extra }),
    xml: () => page.renderPropertyCapabilityXml(result, { state }),
  }, env);
}

async function handleBrowse(request, env, facet) {
  const url = new URL(request.url);
  // The Rules document owns its own address: its agency filter is a display name,
  // which the legacy agency-to-scope rewrite below would turn into a facet it ignores.
  if (facet === "rules") return handleRulesPage(request, env, url);
  if (facet === "property") {
    if (url.pathname === "/browse/property") {
      url.pathname = "/browse/property/";
      return Response.redirect(url, 301);
    }
    const legacyFilters = [...url.searchParams].some(([key, value]) => {
      if (!value || key === "q" || key === "boro" || !LEGACY_ROUTE_PARAMETERS.property.has(key)) return false;
      return key !== "process" || (value !== "all" && !Object.hasOwn(PROPERTY_LAYERS, value.toLowerCase()));
    });
    if (wantsSemanticXml(request) || (url.searchParams.get("ui") !== "legacy" && !legacyFilters)) {
      return handlePropertyPage(request, env, url);
    }
    if ([...url.searchParams.keys()].every((key) => key === "ui" || key === "lang")) {
      return staticAsset(env, request, "/browse/property/");
    }
  }
  // Land is a browse facet and now serves the capability page by default (unless
  // map view or explicit `?ui=legacy` / `LAND_CAPABILITY_PAGE="false"` opt-out).
  if (
    facet === "zoning"
    && url.searchParams.get("view") !== "map"
    && url.searchParams.get("ui") !== "legacy"
    && env?.LAND_CAPABILITY_PAGE !== "false"
  ) {
    return handleLandPage(request, env, url);
  }
  const canonical = canonicalizeBrowseUrl(url.href);
  if (canonical !== `${url.pathname}${url.search}`) {
    return Response.redirect(new URL(canonical, url.origin), 302);
  }
  if (facet === "meetings") return handleMeetingsPage(request, env, url);
  if (facet === "contracts") {
    const target = canonicalContractsPath(url);
    if (target) return Response.redirect(new URL(target, url.origin), 302);
    return handleContractsPage(request, env, url);
  }
  const asset = await staticAsset(env, request, browseAssetPath(facet, url.pathname));
  if (!hasBrowseFilters(url) || request.method === "HEAD") return asset;
  try {
    const config = BROWSE_FACETS[facet];
    const dataResponse = await staticAsset(env, request, config.dataPath);
    if (!dataResponse.ok) return asset;
    const payload = await dataResponse.json();
    if (facet === "zoning") {
      const hearingsResponse = await staticAsset(env, request, "/data/land_upcoming_hearings.json");
      if (hearingsResponse.ok) payload.hearings = (await hearingsResponse.json()).hearings || [];
    }
    const view = buildBrowseView(facet, payload, url.searchParams, {
      semanticArtifact: facet === "rules" ? rulesSemanticLaneArtifact : null,
      // determinism-lint: allow clock the edge worker is the boundary that reads the day and passes it in; buildBrowseView() itself stays a pure function of its arguments.
      clock: new Date(),
    });
    const response = rewrittenResponse(asset, 200, "public, max-age=120, s-maxage=300, stale-while-revalidate=3600");
    return new HTMLRewriter()
      .on(`#${config.container}`, { element(element) {
        element.setAttribute("data-edge-filtered", "true");
        element.setInnerContent(renderBrowseView(view), { html: true });
      } })
      .transform(response);
  } catch (_error) {
    return asset;
  }
}

async function handleConsultation(request, env, route) {
  const url = new URL(request.url);
  if (!route.id && [...url.searchParams].length && request.method === "GET") {
    const html = renderConsultationCollectionDocument(buildConsultationCollection({ query: url.searchParams }));
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120, s-maxage=300", "X-Content-Type-Options": "nosniff" } });
  }
  const path = route.id ? `/consultations/${encodeURIComponent(route.id)}/` : "/consultations/";
  const asset = await staticAsset(env, request, path);
  if (asset.ok) return asset;
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Consultation not found · CityScroll</title></head><body><main><h1>Consultation not found</h1><p>The consultation is not in the current materialized collection.</p><p><a href="/consultations/">Browse consultations</a></p></main></body></html>`;
  return new Response(body, { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff" } });
}

async function handleBrowseConcept(request, env, concept) {
  const url = new URL(request.url);
  // People is a browse concept and now serves the capability page by default
  // unless explicit `?ui=legacy` or `PEOPLE_CAPABILITY_PAGE="false"` opt-out.
  if (
    concept === "people"
    && url.searchParams.get("ui") !== "legacy"
    && env?.PEOPLE_CAPABILITY_PAGE !== "false"
  ) {
    return handlePeoplePage(request, env, url);
  }
  if (concept === "places" && url.searchParams.get("ui") !== "legacy") {
    const target = new URL("/near-you/", url.origin);
    target.search = url.search;
    return Response.redirect(target.toString(), 302);
  }
  return staticAsset(env, request, `/browse/${concept}/`);
}

async function handleLobbyingAwardsPage(request, env, url) {
  if (url.pathname === "/browse/lobbying-awards") {
    const target = new URL(url.href);
    target.pathname = "/browse/lobbying-awards/";
    return Response.redirect(target.toString(), 301);
  }
  const view = await import("./lobbying_awards_view.mjs");
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const indexDoc = await view.loadLobbyingAwardsIndex({
    readAsset: (assetPath) => staticAsset(env, snapshotRequest, assetPath),
  });
  const state = view.parseLobbyingAwardsQuery(url.searchParams);
  const result = view.queryLobbyingAwards(indexDoc, state);
  if (state.format === "csv") {
    const csv = view.renderLobbyingAwardsCsv(result);
    return new Response(request.method === "HEAD" ? null : csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="lobbying-awards.csv"',
        "Cache-Control": "public, max-age=120, s-maxage=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const html = view.renderLobbyingAwardsPage(result, { origin: url.origin });
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleBrowseObject(request, env, object) {
  if (object === "exams") return handleExamsPage(request, env, new URL(request.url));
  if (object === "lobbying-awards") return handleLobbyingAwardsPage(request, env, new URL(request.url));
  return staticAsset(env, request, BROWSE_OBJECTS[object].route);
}

function unavailableBrowseResponse(facet) {
  const canonical = facet === "land" ? "/browse/zoning/" : "/browse/";
  const label = facet === "land" ? "Land is now Browse → Zoning" : "That Browse section is unavailable";
  const linkLabel = canonical === "/browse/zoning/" ? "Open Zoning" : "Back to Browse";
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${label} · CityScroll</title></head><body><main><h1>${label}</h1><p>Choose a current Browse section to continue.</p><p><a href="${canonical}">${linkLabel}</a></p></main></body></html>`;
  return new Response(body, {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
}

async function handleVendor(request, env, id) {
  const stem = vendorStem(id);
  if (stem.length < 3) {
    return new Response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Vendor not found · CityScroll</title></head><body><main><h1>Vendor not found</h1><p><a href=\"/browse/contracts/\">Browse contracts</a></p></main></body></html>", {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
    });
  }
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const [browse, buildCommit, dosLookup] = await Promise.all([
    readVendorContracts(env, stem),
    staticAsset(env, snapshotRequest, "/artifact-manifest.json")
      .then((res) => (res?.ok ? res.json() : null))
      .then((manifest) => manifest?.source_commit_sha)
      .catch(() => null),
    staticAsset(env, snapshotRequest, "/data/dos_entities_vendor_lookup.json")
      .then((res) => (res?.ok ? res.json() : null))
      .catch(() => null),
  ]);
  primeVendorDosLookup(dosLookup);
  return vendorPageResponse(request, buildVendorDocumentView(stem, browse), env, { buildCommit });
}

async function handleEntity(request, env, entity) {
  let id = entity.id;
  try { id = decodeURIComponent(entity.id); } catch (_error) { return new Response("Invalid entity id", { status: 400 }); }
  const url = new URL(request.url);
  if (entity.family === "agencies") {
    const aliasTarget = agencyRouteAliasTarget(id);
    if (aliasTarget && aliasTarget !== id) {
      url.pathname = `/agencies/${encodeURIComponent(aliasTarget)}/`;
      return new Response(null, {
        status: 308,
        headers: {
          Location: url.toString(),
          "Cache-Control": "public, max-age=86400, s-maxage=31536000, immutable",
        },
      });
    }
  }
  const wantsInteractive = url.searchParams.has("tab");
  // A vendor document is a standalone page projected from the Contracts read;
  // only ?tab= keeps the interactive profile for its forecast and deep tabs.
  if (entity.family === "vendors" && !wantsInteractive) return handleVendor(request, env, id);
  // A Council member in the materialized member list is a static-first
  // document. ?tab= keeps the interactive profile, and so does the
  // meeting-scoped ?event=/?notice= view, which is an interactive read of one
  // roll call. An id the member list does not carry falls through unchanged.
  if (
    entity.family === "officials"
    && !wantsInteractive
    && !url.searchParams.has("event")
    && !url.searchParams.has("notice")
  ) {
    const official = await handleOfficial(request, env, id);
    if (official) return official;
  }
  // Agency constellation documents are static-first (parcel-biography shape).
  // ?tab= keeps the interactive SPA profile for forecast/deep tabs. Only treat
  // a path hit as a constellation when the body is that document — ASSETS may
  // fall through to the SPA shell for unknown agency ids.
  if (entity.family === "agencies" && !wantsInteractive) {
    const documentPath = `/agencies/${encodeURIComponent(id)}/`;
    const document = await staticAsset(env, request, documentPath);
    let probe = "";
    if (document.ok) {
      probe = await document.clone().text();
      if (probe.includes('data-civic-object-kind="agency-constellation"')) {
        // Preserve shareable as_of + claim query params on the composed document canonical.
        const params = new URLSearchParams();
        const asOf = String(url.searchParams.get("as_of") || "").trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(asOf)) params.set("as_of", asOf);
        const claim = String(url.searchParams.get("claim") || "").trim().slice(0, 200);
        if (claim) params.set("claim", claim);
        const query = params.toString();
        const canonicalPath = query ? `${documentPath}?${query}` : documentPath;
        return handleComposedObject(request, env, documentPath, canonicalPath);
      }
    }
    const uncertaintyKind = agencyRouteUncertaintyKind(id, defaultRouteIdentityReport);
    if (uncertaintyKind && !probe.includes('data-civic-object-kind="agency-constellation"')) {
      const projection = projectInstitutionProfileNavigation({
        identity: { canonical_id: id, canonical_name: id.replace(/-/g, " ") },
        publisherRow: null,
        hasRoute: uncertaintyKind === "unresolved",
        routeIdentityReport: defaultRouteIdentityReport,
      });
      const body = renderInstitutionUncertaintyDocument(projection, {
        title: uncertaintyKind === "collision" ? "Publisher identity collision" : "Unresolved agency route",
        renderNavigation: renderAgencyIdentityCoverageSection,
      });
      return new Response(request.method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=3600",
        },
      });
    }
  }
  const asset = await staticAsset(env, request, "/");
  if (!asset.ok) return asset;
  const canonical = `https://cityscroll.org/${entity.family}/${encodeURIComponent(id)}/`;
  const response = rewrittenResponse(asset, 200, "public, max-age=120, s-maxage=300, stale-while-revalidate=3600");
  // Node unit tests do not provide the Workers HTMLRewriter runtime. The route
  // contract is still testable there; production applies the metadata rewrite.
  if (typeof HTMLRewriter === "undefined") return request.method === "HEAD"
    ? new Response(null, { status: 200, headers: response.headers })
    : response;
  const transformed = new HTMLRewriter()
    .on('link[rel="canonical"]', { element(element) { element.setAttribute("href", canonical); } })
    .on('meta[property="og:url"]', { element(element) { element.setAttribute("content", canonical); } })
    .transform(response);
  if (request.method === "HEAD") return new Response(null, { status: 200, headers: transformed.headers });
  return transformed;
}

/** Server-render one Council member, or null when the member list lacks the id. */
async function handleOfficial(request, env, value) {
  const id = normalizeOfficialId(value);
  if (!id) return null;
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const loadJson = async (path) => {
    try {
      const res = await staticAsset(env, snapshotRequest, path);
      return res?.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const people = await loadJson("/data/person_hub_lookup.json");
  if (!people?.by_person_id?.[id]) return null;
  const [committeeGraph, personVotes, geography] = await Promise.all([
    loadJson("/data/committee_graph_lookup.json"),
    loadJson("/data/person_votes_lookup.json"),
    loadJson("/data/community_board_geography_lookup.json"),
  ]);
  let html = "";
  try {
    html = renderOfficialDocument(
      buildOfficialDocumentView(id, { people, committeeGraph, personVotes, geography }),
      { currentHref: request.url },
    );
  } catch (_error) {
    html = "";
  }
  if (!html) return null;
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD"
    ? new Response(null, { status: 200, headers })
    : new Response(html, { status: 200, headers });
}

function committeeUnavailableResponse() {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Committee record not found · CityScroll</title></head><body><main><h1>Committee record not found</h1><p><a href="/browse/people/">Browse people and organizations</a></p></main></body></html>`;
  return new Response(body, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleCommittee(request, env, id) {
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const [graphResponse, peopleResponse] = await Promise.all([
    staticAsset(env, snapshotRequest, "/data/committee_graph_lookup.json"),
    staticAsset(env, snapshotRequest, "/data/person_hub_lookup.json"),
  ]);
  if (!graphResponse.ok || !peopleResponse.ok) return committeeUnavailableResponse();
  let view = null;
  try {
    const [graph, people] = await Promise.all([graphResponse.json(), peopleResponse.json()]);
    view = buildCommitteeDocumentView(graph, people, id);
  } catch (_error) {
    view = null;
  }
  if (!view) return committeeUnavailableResponse();
  const html = renderCommitteeDocument(view, { currentHref: request.url });
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD"
    ? new Response(null, { status: 200, headers })
    : new Response(html, { status: 200, headers });
}

function landProjectUnavailableResponse() {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Land-use project not found · CityScroll</title>${renderCivicDocumentAssets("/")}</head><body><main><h1>Land-use project not found</h1><p>This land-use application is not in the current materialized catalog.</p><p><a href="/browse/zoning/">Browse land &amp; zoning</a></p></main></body></html>`;
  return new Response(body, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Our own stored land answers. Null sends a page to its committed list. */
async function storedLandAnswer(readModel, cacheTtl) {
  try {
    const response = await fetch(readModel, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4_000),
      cf: { cacheTtl, cacheEverything: true },
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function latestLandProjectRead(id) {
  const readModel = new URL(LAND_PROJECT_READ_MODEL);
  readModel.searchParams.set("id", id);
  const answer = await storedLandAnswer(readModel, 300);
  return answer?.availability === "available" ? answer.project : null;
}

async function handleLandProject(request, env, id) {
  const snapshotRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const loadJson = async (path) => {
    try {
      const res = await staticAsset(env, snapshotRequest, path);
      return res?.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const [catalog, defaultUlurp, placeMembership, boardPositions, landMatterLinks, matterIndex, crossDomain, upcomingHearings, latestRead] = await Promise.all([
    loadJson("/data/land_project_catalog.json"),
    loadJson("/data/land_default_ulurp.json"),
    loadJson("/data/land_place_membership.json"),
    loadJson("/data/community_board_land_positions.json"),
    loadJson("/data/council_land_matter_links.json"),
    loadJson("/data/legislative_matter_index.json"),
    loadJson("/data/property_cross_domain_lookup.json"),
    loadJson("/data/land_upcoming_hearings.json"),
    latestLandProjectRead(id),
  ]);
  const view = buildLandProjectDocumentView(id, {
    catalog,
    defaultUlurp,
    placeMembership,
    boardPositions,
    landMatterLinks,
    matterIndex,
    crossDomain,
    upcomingHearings,
    latestRead,
  });
  // A retired `#land/<id>` address arrives here marked by the browser forwarder.
  // A served record drops the marker; only an id this page cannot serve goes
  // on to the retained application, so old bookmarks never dead-end.
  const url = new URL(request.url);
  if (url.searchParams.get("via") === "land-hash") {
    if (!view) return Response.redirect(new URL(`/app/#land/${encodeURIComponent(id)}`, url.origin).toString(), 302);
    url.searchParams.delete("via");
    return Response.redirect(url.toString(), 302);
  }
  if (!view) return landProjectUnavailableResponse();
  const html = renderLandProjectDocument(view, { currentHref: request.url });
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=1800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
  };
  return request.method === "HEAD"
    ? new Response(null, { status: 200, headers })
    : new Response(html, { status: 200, headers });
}

async function handleDataHealth(request) {
  const url = new URL(request.url);
  if (url.pathname !== DATA_HEALTH_PATH) {
    url.pathname = DATA_HEALTH_PATH;
    return Response.redirect(url, 308);
  }
  return handleRecordDatesPage(request);
}

/**
 * Pages-only hosts (preview, pages.dev, www) and root queries on the canonical
 * host arrive here because `site/_routes.json` includes `/`. A recognized Near
 * You parameter forwards to `/near-you/` with the query preserved so the Worker
 * route `/near-you*` serves the live local document. Unrecognized or tracking
 * parameters fall through to the static Civic Hub home document without redirect.
 */
async function handleDefaultLocalHome(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path !== "/") return null;
  if (url.search && nearYouRootSearchSelectsLegacy(url.search)) {
    const target = new URL("/near-you/", url.origin);
    target.search = url.search;
    return Response.redirect(target.toString(), 302);
  }
  const shell = await staticAsset(env, request, "/near-you/");
  if (shell?.ok) return shell;
  const indexed = await staticAsset(env, request, "/near-you/index.html");
  return indexed?.ok ? indexed : null;
}

const BARE_LEGACY_COLLECTION_REDIRECTS = Object.freeze({
  "/land": "/browse/zoning/",
  "/zoning": "/browse/zoning/",
  "/rules": "/browse/rules/",
  "/exams": "/browse/exams/",
  "/people": "/browse/people/",
  "/meetings": "/browse/meetings/",
  "/contracts": "/browse/contracts/",
});

function bareLegacyCollectionRedirect(url) {
  const normalized = url.pathname.replace(/\/+$/, "");
  const targetPath = BARE_LEGACY_COLLECTION_REDIRECTS[normalized];
  if (!targetPath) return null;
  const target = new URL(targetPath, url.origin);
  target.search = url.search;
  return Response.redirect(target.toString(), 301);
}

// This namespace is already covered by the Pages /browse/* Function.
export const codePrefix = "/browse/_code/";
const codeConfig = "__STATIC_CODE_PATHS__";
const codePaths = Array.isArray(codeConfig) ? new Set(codeConfig.slice(1)) : null;

export function stampDocument(html, prefix, paths, pathname) {
  const base = new URL(pathname, "https://document.invalid");
  const href = html.match(/<base\b[^>]*\bhref=["']([^"']+)["']/i)?.[1];
  const root = href ? new URL(href, base) : base;
  return html.replace(/<(?:script|link)\b[^>]*>/gi, tag =>
    tag.replace(/(\s(?:src|href)\s*=\s*["'])((?!\/\/)[\w./-]+\.(?:m?js|css))(?:\?v=[\w.-]+)?(["'])/gi,
      (whole, start, path, end) => {
        const url = new URL(path, root);
        return url.origin === base.origin && paths.has(url.pathname.slice(1))
          ? start + prefix + url.pathname + end : whole;
      }));
}

// The static asset binding receives the same URL and method, without the caller's headers.
function codeRequest(request) {
  return new Request(request.url, { method: request.method });
}

export async function serveCode(request, assets) {
  const url = new URL(request.url);
  const missing = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!/^\/browse\/_code\/[a-f0-9]{64}\/(?:[\w.-]+\/)*[\w.-]+\.(?:m?js|css)$/.test(url.pathname)) return missing();
  const asset = await assets.fetch(codeRequest(request));
  const type = asset.headers.get("Content-Type")?.split(";")[0];
  // Missing static files can be successful HTML shell responses on Pages.
  if (asset.status !== 200 || !(url.pathname.endsWith(".css")
    ? type === "text/css" : /^(application|text)\/javascript$/.test(type))) return missing();
  const headers = new Headers(asset.headers);
  headers.set("Cache-Control", url.search
    ? "public, max-age=0, must-revalidate" : "public, max-age=31536000, immutable");
  return new Response(asset.body, { headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith(codePrefix) && env?.ASSETS && ["GET", "HEAD"].includes(request.method)) {
      return serveCode(request, env.ASSETS);
    }
    const response = await routes.fetch(request, env, ctx);
    if (!codePaths || !response.body || !response.headers.get("Content-Type")?.startsWith("text/html")) return response;
    const headers = new Headers(response.headers);
    for (const name of ["Content-Length", "Content-Encoding", "ETag"]) headers.delete(name);
    const html = stampDocument(await response.text(), codeConfig[0], codePaths, url.pathname);
    return new Response(html, { status: response.status, headers });
  },
};

// www still publishes this repository's organization documents. The apex
// hostname serves the organization copies, so these addresses leave www.
// Fragments stay with the browser; they are not part of the request URL.
export const WWW_APEX_ORGANIZATION_REDIRECTS = Object.freeze({
  "/about": "https://cityscroll.org/about",
  "/about.html": "https://cityscroll.org/about.html",
  "/about/": "https://cityscroll.org/about/",
  "/privacy": "https://cityscroll.org/privacy",
  "/privacy.html": "https://cityscroll.org/privacy.html",
  "/standards": "https://cityscroll.org/standards",
  "/standards.html": "https://cityscroll.org/standards.html",
  "/changelog": "https://cityscroll.org/changelog",
  "/changelog.html": "https://cityscroll.org/changelog.html",
});

export function wwwApexOrganizationRedirect(requestUrl) {
  const url = new URL(requestUrl);
  if (url.hostname.toLowerCase() !== "www.cityscroll.org") return null;
  const targetPath = WWW_APEX_ORGANIZATION_REDIRECTS[url.pathname];
  if (!targetPath) return null;
  const target = new URL(targetPath);
  target.search = url.search;
  return target.toString();
}

function agencyYearReviewNotFound(request) {
  return pageNotFound(request, "/agencies/", "Agencies");
}

function pageNotFound(request, href, label) {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=60",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
  };
  const body = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Page not found · CityScroll</title><link rel=\"stylesheet\" href=\"/brand.css\"></head><body><main><h1>Page not found</h1><p>CityScroll has no page at this address.</p><p><a href=\"" + href + "\">" + label + "</a></p></main></body></html>";
  return request.method === "HEAD" ? new Response(null, { status: 404, headers }) : new Response(body, { status: 404, headers });
}

/** The commit of the deployed build, or null when the build did not name one. */
async function deployedBuildCommit(env, request) {
  try {
    const report = await (await staticAsset(env, request, "/data/first_class_freshness_report.json")).json();
    return /^[a-f0-9]{40}$/.test(String(report?.deployment_identity || "")) ? report.deployment_identity : null;
  } catch {
    return null;
  }
}

/** Reads one published file from the data store, keeping its status and exact bytes. */
async function publishedFile(env, path) {
  const fetchImpl = typeof env?.DATA_PLANE_FETCH === "function" ? env.DATA_PLANE_FETCH : (...args) => fetch(...args);
  try {
    return await fetchImpl(new URL(path, env?.DATA_PLANE_ORIGIN || SHARED_MEETING_DATA_ORIGIN).toString(), {
      headers: { Accept: "application/json" },
      cf: { cacheTtl: 300, cacheEverything: true },
    });
  } catch {
    return null;
  }
}

async function handleMtaContract(request, env, route) {
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  return handleMtaContractPage(request, route, {
    read: (path) => publishedFile(env, path),
    buildCommit: () => deployedBuildCommit(env, readRequest),
    notFound: () => pageNotFound(request, "/mta-contracts/", "Look up an MTA contract"),
  });
}

/** The Leads front page, suggested questions, individual lead pages (including dated @YYYY-MM-DD snapshots), Atom feeds, and published case CSVs. */
async function handleLeads(request, env, route) {
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const read = (path) => staticAsset(env, readRequest, path);
  const hasDataPlane = typeof env?.DATA_PLANE_FETCH === "function"
    || Boolean(env?.DATA_PLANE_ORIGIN)
    || env?.CF_PAGES === "1"
    || env?.PROCUREMENT_GROUP_READS === "true"
    || Boolean(request?.headers?.has?.("cf-ray"));
  const readChanges = hasDataPlane ? (path) => publishedFile(env, path) : null;
  if (route.kind === "questions") {
    return handleLeadQuestionsPage(request, route, { read });
  }
  if (route.kind === "method") {
    return handleLeadMethodPage(request, route, { read });
  }
  if (route.kind === "feed") {
    return handleLeadsFeed(request, route, {
      read,
      readChanges,
      notFound: () => pageNotFound(request, "/leads/", "All leads"),
    });
  }
  if (route.kind === "lead" || route.kind === "lead-cases-csv") {
    return handleLeadPage(request, route, {
      read,
      readDataPlane: (path) => publishedFile(env, path),
      readChanges,
      notFound: () => pageNotFound(request, "/leads/", "All leads"),
      env,
    });
  }
  return handleLeadsFrontPage(request, route, { read, readChanges });
}

/** Individual case reader at /case/<id> plus dated @YYYY-MM-DD snapshots and SVG cards. */
async function handleCase(request, env, route) {
  const url = new URL(request.url);
  if ((route.at !== undefined && route.at !== null) || route.card || url.searchParams.has("as_of")) {
    return handleDatedCasePage(request, route, {
      readDataPlane: (path) => publishedFile(env, path),
      notFound: () => pageNotFound(request, "/leads/", "All leads"),
    });
  }
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  return handleCasePage(request, route, {
    read: (path) => staticAsset(env, readRequest, path),
    readDataPlane: (path) => publishedFile(env, path),
    notFound: () => pageNotFound(request, "/leads/", "All leads"),
    env,
  });
}

async function handleCapitalProject(request, env, route) {
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  return handleCapitalProjectPage(request, route, {
    read: (path) => publishedFile(env, path),
    buildCommit: () => deployedBuildCommit(env, readRequest),
    notFound: () => pageNotFound(request, "/capital-projects/", "Look up a capital project"),
  });
}

/**
 * The oversight read model with the figures published since the site was built,
 * or null when none can be read. The pages built with the site then stand in,
 * under their own date. One published file that cannot be read or used leaves
 * the others in place.
 */
async function currentOversightModel(env, request) {
  const [committed, bids, findings] = await Promise.all([
    staticAsset(env, request, `/${PROCUREMENT_OVERSIGHT_URL}`).catch(() => null),
    publishedFile(env, `/${PUBLISHED_BID_COMPETITION_PATH}`).catch(() => null),
    publishedFile(env, `/${PUBLISHED_FINDINGS_PATH}`).catch(() => null),
  ]);
  if (!committed?.ok) return null;
  let model = await committed.json().catch(() => null);
  let used = 0;
  for (const [answer, put] of [[findings, withPublishedFindings], [bids, withPublishedBidCompetition]]) {
    if (!model || !answer?.ok) continue;
    try {
      model = put(model, await answer.json());
      used += 1;
    } catch {
      // The entries already in the model stand.
    }
  }
  return used ? model : null;
}

/** Legacy /oversight index paths that permanently moved to /leads/. */
const OVERSIGHT_LIST_PATHS = new Set(["/oversight", "/oversight/", "/oversight/index.html"]);

/** A finding with the figures published last, or null to serve the page built with the site. */
async function currentFindingPage(env, request, slug) {
  const model = await currentOversightModel(env, request);
  try {
    return model && oversightFindingPage(model, slug);
  } catch {
    return null;
  }
}

async function handleOversightFinding(request, env, route) {
  const origin = new URL(request.url).origin;
  if (route.file === "" && Object.hasOwn(OVERSIGHT_TO_LEAD_SLUGS, route.slug)) {
    return Response.redirect(`${origin}/leads/${OVERSIGHT_TO_LEAD_SLUGS[route.slug]}`, 301);
  }
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const response = await staticAsset(env, readRequest, "/data/procurement_oversight_pages.json");
  const document = response.ok ? await response.json().catch(() => null) : null;
  if (!document?.pages) return new Response("This page could not be read. Please try again.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60" } });
  const built = Object.hasOwn(document.pages, route.slug) ? document.pages[route.slug] : null;
  const page = built && (await currentFindingPage(env, readRequest, route.slug) ?? built);
  const body = route.file === "" ? page?.html : route.file === "table.csv" ? page?.table_csv : null;
  if (!body) return pageNotFound(request, "/leads/", "All leads");
  if (!route.slash) return Response.redirect(`${origin}/oversight/${route.slug}/`, 301);
  const headers = {
    "Content-Type": route.file ? "text/csv; charset=utf-8" : "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  };
  return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
}

async function handleAgencyYearReview(request, env, route) {
  const canonicalId = reviewedAgencyId(route.segment);
  const year = Number(route.year);
  if (!canonicalId || !Number.isInteger(year)) return agencyYearReviewNotFound(request);
  // determinism-lint: allow clock the edge worker reads the New York calendar year and only requests editions through that year; the article renderer stays a pure function of its arguments.
  const currentYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(new Date()));
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const loaded = await loadAgencyYearReview(async (path) => {
    const response = await staticAsset(env, readRequest, path);
    if (!response.ok) return null;
    try { return await response.json(); } catch { return null; }
  }, currentYear, year, canonicalId);
  if (!loaded) return agencyYearReviewNotFound(request);
  const { object, index, publishedYears, publishedAgencies } = loaded;
  let segment = route.segment;
  try { segment = decodeURIComponent(route.segment); } catch { segment = route.segment; }
  const path = route.share ? agencyYearReviewSharePath(canonicalId, year) : agencyYearReviewPath(canonicalId, year);
  const origin = new URL(request.url).origin;
  if (route.family !== "agencies" || segment !== canonicalId) return Response.redirect(`${origin}${path}`, 308);
  if (!route.share && !new URL(request.url).pathname.endsWith("/")) return Response.redirect(`${origin}${path}`, 301);
  const headers = route.share
    ? {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    }
    : {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  if (route.share) {
    const built = buildAgencyYearReview({
      agency: object.agency,
      edition: {
        year: index.year,
        status: index.status,
        open_until: index.open_until,
        read_through: index.read_through,
        agencies: index.agencies,
      },
    });
    const svg = renderYearReviewShareImage({ headline: built.headline, agencyName: built.names.full, year: built.year });
    return new Response(svg, { status: 200, headers });
  }
  const html = renderAgencyYearReviewDocument({
    agency: object.agency,
    edition: {
      year: index.year,
      status: index.status,
      open_until: index.open_until,
      read_through: index.read_through,
      agencies: index.agencies,
    },
    publishedYears,
    publishedAgencies,
  });
  return new Response(html, { status: 200, headers });
}

async function handleCityYearReview(request, env, route) {
  const year = Number(route.year);
  if (!Number.isInteger(year)) return agencyYearReviewNotFound(request);
  // determinism-lint: allow clock the edge worker reads the New York calendar year and only requests editions through that year; the article renderer stays a pure function of its arguments.
  const currentYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(new Date()));
  const readRequest = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
  const readBytes = async (pathname) => {
    const response = await staticAsset(env, readRequest, pathname);
    if (isMissingDataAsset(response, pathname)) return null;
    try { return new Uint8Array(await response.arrayBuffer()); } catch { return null; }
  };
  const loaded = await loadCityYearReview(readBytes, currentYear, year);
  if (!loaded) return agencyYearReviewNotFound(request);
  const origin = new URL(request.url).origin;
  if (!route.share && !new URL(request.url).pathname.endsWith("/")) return Response.redirect(`${origin}${cityYearReviewPath(year)}`, 301);
  const headers = route.share
    ? {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    }
    : {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  if (route.share) {
    return new Response(renderCityYearReviewShareImage(year), { status: 200, headers });
  }
  const buildCommit = await deployedBuildCommit(env, readRequest);
  const digest = await crypto.subtle.digest("SHA-256", loaded.indexBytes);
  const inputSha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const html = renderCityYearReviewDocument({
    index: loaded.index,
    publishedYears: loaded.publishedYears,
    inputSha256,
    buildCommit,
  });
  return new Response(html, { status: 200, headers });
}

const routes = {
  async fetch(request, env, ctx) {
    if (["GET", "HEAD"].includes(request.method)) {
      const apexOrganization = wwwApexOrganizationRedirect(request.url);
      if (apexOrganization) return Response.redirect(apexOrganization, 301);
      const guideRedirect = guideLocaleRedirect(request.url);
      if (guideRedirect) return Response.redirect(new URL(guideRedirect, request.url).toString(), 302);
    }
    if (!env?.ASSETS) return new Response("Static asset binding unavailable", { status: 503 });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    const url = new URL(request.url);
    if (["GET", "HEAD"].includes(request.method)) {
      const defaultHome = await handleDefaultLocalHome(request, env, url);
      if (defaultHome) return defaultHome;
    }
    const assertion = assertionTarget(url);
    if (assertion) return handleAssertion(request, env, assertion);
    const agendaItem = safeRegulatoryAgendaItem(url.pathname);
    if (agendaItem) return handleRegulatoryAgendaItem(request, agendaItem);
    const rulemaking = safeRulemaking(url.pathname);
    if (rulemaking) return handleRulemaking(request, rulemaking);
    const id = safeId(url.pathname);
    if (id) return handleNotice(request, env, id);
    const mandateId = safeMandate(url.pathname);
    if (mandateId) return handleMandate(request, env, mandateId);
    const matterId = safeMatter(url.pathname);
    if (matterId) return handleMatter(request, env, matterId);
    if (url.pathname === "/meeting.ics") return handleMeetingICS(request, env);
    const meetingId = safeMeeting(url.pathname);
    if (meetingId) return handleMeeting(request, env, meetingId);
    const procurementId = safeProcurement(url.pathname);
    if (procurementId) return handleProcurement(request, env, procurementId);
    const examNumber = safeExamNumber(url.pathname);
    if (examNumber) return handleExam(request, env, examNumber);
    const pack = safeMonitorPack(url.pathname);
    if (pack) return handleComposedObject(request, env, `/following/packs/${pack}/`, `/following/packs/${pack}/`);
    const district = safeDistrictDigest(url.pathname);
    if (district) return handleComposedObject(request, env, `/districts/council/${district}/digest/`, `/districts/council/${district}/digest/`);
    const parcel = safeParcel(url.pathname);
    if (parcel) {
      const path = `/parcels/${parcel}/`;
      const asOf = String(url.searchParams.get("as_of") || "").trim();
      const validAsOf = /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? asOf : "";
      const canonical = validAsOf ? `${path}?as_of=${asOf}` : path;
      // The exact-BBL shard carries the wider civic parcel universe and the
      // open-data spines; the static document remains the fallback.
      const spine = await parcelSpineDocument(request, env, parcel, validAsOf);
      if (spine) return handleComposedObject(request, env, path, canonical, { asset: spine });
      const snapshot = request.method === "HEAD" ? new Request(request, { method: "GET" }) : request;
      const asset = await staticAsset(env, snapshot, path);
      if (asset.ok && !/data-primary-context="home"|id="tab-money"/.test(await asset.clone().text())) {
        return handleComposedObject(request, env, path, canonical, { asset });
      }
      const page = await import("./property_capability_page.mjs");
      const { result } = await page.loadPropertyPage({ q: parcel, borough: "", process: "", page: 1 }, {
        readAsset: (assetPath) => staticAsset(env, snapshot, assetPath),
      });
      const row = result.results[0];
      if (row) {
        const summary = new Response(page.renderPropertyParcelSummary(row), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
        return handleComposedObject(request, env, path, canonical, { asset: summary });
      }
      return new Response(request.method === "HEAD" ? null : "Parcel not available.\n", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const committee = safeCommittee(url.pathname);
    if (committee) return handleCommittee(request, env, committee);
    const landProject = safeLandProject(url.pathname);
    if (landProject) return handleLandProject(request, env, landProject);
    const adminCode = safeAdminCode(url.pathname);
    if (adminCode) return handleAdminCode(request, env, adminCode);
    const consultation = safeConsultations(url.pathname);
    if (consultation) return handleConsultation(request, env, consultation);
    if (/\/index\.html?$/i.test(url.pathname)) {
      // A copied file address inside a projected family opens its document.
      const retiredIndex = retiredFallbackResponse(request, url);
      if (retiredIndex) return retiredIndex;
    }
    const browse = browseRoute(url.pathname);
    if (browse.kind === "landing") {
      // A record search that was posted back to Browse as traversal metadata is
      // canonically a Search request.
      const recordSearch = legacyBrowseRecordSearchTarget(url.href);
      if (recordSearch) return Response.redirect(new URL(recordSearch, url.origin), 302);
      if (url.pathname === "/browse") {
        url.pathname = "/browse/";
        return Response.redirect(url.toString(), 301);
      }
      return handleBrowseDirectory(request, env, url);
    }
    if (browse.kind === "facet") return handleBrowse(request, env, browse.facet);
    if (browse.kind === "concept") return handleBrowseConcept(request, env, browse.concept);
    if (browse.kind === "object") return handleBrowseObject(request, env, browse.object);
    if (browse.kind === "unknown") {
      if (browse.facet === "land") {
        if (url.searchParams.get("ui") === "cap" || env?.LAND_CAPABILITY_PAGE === "true") {
          return handleLandPage(request, env, url);
        }
        return Response.redirect(new URL("/browse/zoning/", request.url), 302);
      }
      if (browse.facet === "vendors") {
        const target = new URL("/vendors/", url.origin);
        target.search = url.search;
        return Response.redirect(target.toString(), 301);
      }
      return unavailableBrowseResponse(browse.facet);
    }
    if (isVendorDirectoryPath(url.pathname)) {
      // /vendors and /vendors/ are the canonical directory; the old interactive
      // profile keeps ?tab=.
      if (url.pathname === "/vendors") {
        url.pathname = "/vendors/";
        return Response.redirect(url.toString(), 301);
      }
      return handleVendorDirectory(request, env, ctx);
    }
    const capitalProject = capitalProjectRoute(url.pathname);
    if (capitalProject) return handleCapitalProject(request, env, capitalProject);
    const mtaContract = mtaContractRoute(url.pathname);
    if (mtaContract) return handleMtaContract(request, env, mtaContract);
    const leads = leadsRoute(url.pathname);
    if (leads) return handleLeads(request, env, leads);
    const datedCase = caseDatedRoute(url.pathname);
    if (datedCase && (datedCase.at !== null || datedCase.card || url.searchParams.has("as_of"))) {
      return handleCase(request, env, datedCase);
    }
    const caseTarget = caseRoute(url.pathname);
    if (caseTarget) return handleCase(request, env, caseTarget);
    if (datedCase) return handleCase(request, env, datedCase);
    if (/^\/investigate(?:\/(?:index\.html?)?)?$/i.test(url.pathname)) {
      const target = new URL(LEAD_QUESTIONS_PATH, url.origin);
      target.search = url.search;
      return Response.redirect(target.toString(), 301);
    }
    const oversightFinding = oversightFindingRoute(url.pathname);
    if (oversightFinding) return handleOversightFinding(request, env, oversightFinding);
    if (OVERSIGHT_LIST_PATHS.has(url.pathname)) return Response.redirect(`${url.origin}/leads/`, 301);
    const cityReview = cityYearReviewRoute(url.pathname);
    if (cityReview) return handleCityYearReview(request, env, cityReview);
    const yearReview = agencyYearReviewRoute(url.pathname);
    if (yearReview) return handleAgencyYearReview(request, env, yearReview);
    const entity = entityDocument(url.pathname);
    if (entity) return handleEntity(request, env, entity);
    if (isDataHealthPath(url.pathname)) return handleDataHealth(request);
    const bareRedirect = bareLegacyCollectionRedirect(url);
    if (bareRedirect) return bareRedirect;
    const retired = retiredFallbackResponse(request, url);
    if (retired) return retired;
    if (url.pathname === "/agencies" || url.pathname === "/agencies/") {
      return agencyDirectoryDocument(request, env);
    }
    const asset = await env.ASSETS.fetch(request);
    // Cloudflare Pages serves the HTML app shell (200 text/html) for missing paths.
    // Never masquerade an HTML document as a missing script, stylesheet, or sourcemap.
    if (
      asset.status === 200 &&
      /\.(?:js|mjs|css|map)$/i.test(url.pathname) &&
      /\btext\/html\b/i.test(asset.headers.get("content-type") || "")
    ) {
      const headers = {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=3600",
        "X-Content-Type-Options": "nosniff",
      };
      return request.method === "HEAD"
        ? new Response(null, { status: 404, headers })
        : new Response("Not found\n", { status: 404, headers });
    }
    return asset;
  },
};
