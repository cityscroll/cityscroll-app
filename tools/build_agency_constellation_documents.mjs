#!/usr/bin/env node
/**
 * Materialize static agency constellation documents + lookup artifact.
 *
 * Consumes last-known-good entity-intelligence and exam-certification
 * materializations (daily freshness contract). Does not invent joins.
 *
 * Per-agency HTML is a gitignored Pages build artifact. The deferred
 * relationships-data.json views are generated for R2 publication and local
 * development. The relationship fragments, lookup and identity report are
 * committed read models.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AGENCY_GROUPS,
  AGENCY_IDENTITY_CORRECTIONS,
  reconcileAgencyIdentity,
} from "../site/agency_identity.mjs";
import { AGENCY_ROUTE_CLASSIFICATIONS } from "./lib/agency_route_classifications.mjs";
import { agencyPublisherCollisions, publisherAgencyRows } from "./lib/agency_publisher_crosswalk.mjs";
import {
  AGENCY_CONSTELLATION_ER_BASIS,
  AGENCY_CONSTELLATION_METHOD,
  AGENCY_CONSTELLATION_SCHEMA,
  buildAgencyConstellationView,
  renderAgencyConstellationDeferredFragment,
  renderAgencyConstellationDocument,
} from "../site/agency_constellation.mjs";
import { buildAgencyVendorRollups } from "../site/agency_vendor_rollup.mjs";
import { ACCEPTED_IDENTITY_CLASSIFICATIONS } from "../site/agency_search_producer.mjs";
import { buildAgencyIdentityEvidence } from "./lib/agency_identity_evidence.mjs";
import {
  CIVIC_INSTITUTION_PARTY_SPELLINGS,
  civicInstitutionIdForPartyValue,
} from "../site/civic_institution_party_spellings.mjs";
import {
  buildInstitutionRecordCapacityView,
  institutionRecordCapacities,
  institutionRecordCapacityIndex,
} from "../site/civic_institution_record_capacity.mjs";
import { buildAgencyCapacityBrowseContract } from "../site/agency_browse_contract.mjs";
import { agencyBudgetRequestsForAgency } from "../site/community_board_budget_requests.mjs";
import { BROWSE_FACETS } from "../site/browse_view.mjs";
import { canonicalizeBrowseUrl } from "../site/route_migration.mjs";
import { developmentRolesForInstitution } from "../site/civic_institution_development_roles.mjs";
import { BOROUGH_BOARD_NOTICE_ID, SBS_MASTER_SOURCE_REF } from "../site/civic_institution_development_specimens.mjs";
import { accountabilitySourcesFromLookup } from "../site/civic_institution_accountability.mjs";
import {
  BROOKLYN_OFFICE_CANONICAL_ID,
  SPECIMEN_OFFICE_NOTICE_IDS,
} from "../site/civic_institution_borough_office.mjs";
import defaultProceedings from "../site/data/council_committee_proceedings.json" with { type: "json" };
import defaultGoverningProceedings from "../site/data/governing_body_proceedings.json" with { type: "json" };
import {
  BERS_CROSSWALK_ID,
  BERS_ROUTE_ID,
  NYCHA_CANONICAL_ID,
} from "../site/civic_institution_governing_bodies.mjs";
import { renderBoroughBoardDocument } from "../site/civic_institution_related_bodies.mjs";
import { REVIEWED_BOROUGH_BOARDS } from "../site/borough_board_identity.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = join(ROOT, "site");
const LOOKUP = join(SITE, "data/agency_constellation_lookup.json");
const IDENTITY_REPORT = join(SITE, "data/agency_route_identity_report.json");
// economic-development-corporation: Willets Point development-role field case
// (site/civic_institution_development_roles.mjs) — its category match is
// contracts-only, so a day with no open EDC solicitation must not drop the page.
const DEMO_IDS = Object.freeze([
  "parks-and-recreation",
  "housing-preservation-and-development",
  "economic-development-corporation",
]);
// A reviewed identity correction only reaches a reader when the identity it
// separated has its own destination. Publishing the corrected side is what
// turns the register entry into a result someone can open, so these routes
// materialize even before a category joins to them.
const CORRECTED_IDENTITY_IDS = Object.freeze(
  AGENCY_IDENTITY_CORRECTIONS.map((row) => row.corrected_id),
);

function alwaysMaterialized(id) {
  return DEMO_IDS.includes(id) || CORRECTED_IDENTITY_IDS.includes(id);
}

// Agencies already published in the committed constellation lookup stay findable
// when a rolling publisher window empties their only matched category (for
// example a borough president whose sole hosted hearing rolls out of the
// meeting materialization). New empty candidates still stay unpublished.
export function previouslyPublishedAgencyIds(lookupPath = join(SITE, "data/agency_constellation_lookup.json")) {
  if (!existsSync(lookupPath)) return new Set();
  try {
    const previous = readJson(lookupPath);
    return new Set(Object.keys(previous?.by_id || {}));
  } catch {
    return new Set();
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The reviewed redirects this site already publishes. A redirect is a published
 * address: it is needed most once every source has moved to the canonical id,
 * so it stays for as long as its target page exists.
 */
export function publishedRedirects({ report = null, pageIds = new Set() } = {}) {
  const published = new Set((report?.aliases || []).map((row) => row.source_id));
  return AGENCY_ROUTE_CLASSIFICATIONS.filter((row) => row.classification === "alias_to_canonical"
    && published.has(row.source_id) && pageIds.has(row.canonical_id));
}
import { readProcurementBrowsePopulation } from "./lib/procurement_browse_population_io.mjs";

// Mandate predictions are timed against the obligations lookup's own vintage.
// Reading the ambient clock here would make every committed document differ the
// next day, so a rebuild could never reproduce a commit.
function lobbyingFundingStamp(document) {
  const agencies = document?.agencies || {};
  let id = "";
  for (const key of Object.keys(agencies)) {
    if (!id || key < id) id = key;
  }
  const entry = id ? agencies[id] : null;
  if (!entry?.as_of) return "";
  return `lobbying-funding=${entry.as_of.lobbying || ""}|${entry.as_of.council_funding || ""}|${entry.as_of.awards || ""}`;
}

function mandateVintage(sources) {
  const obligations = sources?.obligations;
  const stamp = obligations?.as_of || obligations?.generated_at || null;
  return typeof stamp === "string" && stamp.length >= 10 ? stamp.slice(0, 10) : null;
}

function readLobbyingVendorStems() {
  const path = join(SITE, "data/lobbying_filings/client_vendor_links.json");
  if (!existsSync(path)) return [];
  const links = readJson(path).links;
  if (!Array.isArray(links)) return [];
  return links.map((link) => link?.vendor_stem).filter(Boolean);
}

function loadSources() {
  const intelligencePath = join(SITE, "data/entity_intelligence_lookup.json");
  const procurementAwardsPath = join(SITE, "data/ocp_awards_warehouse_lookup.json");
  const certificationPath = join(SITE, "data/exam_certification_agency_refs.json");
  const staffingExamsPath = join(SITE, "data/staffing_exams.json");
  const obligationsPath = join(SITE, "data/agency_obligations_lookup.json");
  const processConformancePath = join(SITE, "data/process_conformance_lookup.json");
  const agencyLifecycleConformancePath = join(SITE, "data/agency_lifecycle_conformance_lookup.json");
  const fiscalContextPath = join(SITE, "data/agency_fiscal_agency_index.json");
  const rulesDomainPath = join(SITE, "data/rules_domain_observations.json");
  const regulatoryAgendaPath = join(SITE, "data/regulatory_agenda.json");
  const meetingsDomainPath = join(SITE, "data/meetings_domain_observations.json");
  const moneyOpenPath = join(SITE, "data/money_default_open.json");
  const procurementBrowsePath = join(SITE, "data/procurement_browse_rows.json");
  const landProjectsPath = join(SITE, "data/zap_projects_warehouse_lookup.json");
  const crossSpineGatePath = join(SITE, "data/cross_spine_edge_gate.json");
  const ocpAwardsPath = join(SITE, "data/ocp_awards_warehouse_lookup.json");
  const publisherCrosswalkPath = join(ROOT, "worker/src/data/agency_crosswalk.json");
  const passportGraphPath = join(SITE, "data/entity_intelligence_shards/passport_graph.json");
  if (!existsSync(intelligencePath)) {
    throw new Error("Missing site/data/entity_intelligence_lookup.json");
  }
  // The community board budget register, read once for the whole build. It is
  // an optional enrichment here in exactly the sense the board pages treat it:
  // a register that cannot be read has to say so on the agency page rather than
  // let the page build as though no district had ever asked this agency for
  // anything.
  const budgetRegister = readBudgetRegister();
  const procurementBrowse = existsSync(procurementBrowsePath)
    ? readProcurementBrowsePopulation(procurementBrowsePath)
    : null;
  const authorityRows = (procurementBrowse?.rows || []).filter((row) =>
    (row?.source_systems || []).some((system) => (
      /^mta_/.test(String(system || "")) || system === "nys_contract_reporter"
    )));
  return {
    intelligence: readJson(intelligencePath),
    passport_graph: existsSync(passportGraphPath) ? readJson(passportGraphPath) : null,
    procurement_awards: existsSync(procurementAwardsPath) ? readJson(procurementAwardsPath) : null,
    certification: existsSync(certificationPath) ? readJson(certificationPath) : null,
    // Staffing-guide corpus gates which certification exams become public links.
    // Without it, historical civil-service list rows would link to missing /exams/:id/ pages.
    staffing_exams: existsSync(staffingExamsPath) ? readJson(staffingExamsPath) : null,
    obligations: existsSync(obligationsPath) ? readJson(obligationsPath) : null,
    process_conformance: existsSync(processConformancePath) ? readJson(processConformancePath) : null,
    agency_lifecycle_conformance: existsSync(agencyLifecycleConformancePath) ? readJson(agencyLifecycleConformancePath) : null,
    fiscal_context: existsSync(fiscalContextPath) ? readJson(fiscalContextPath) : null,
    rules_domain: existsSync(rulesDomainPath) ? readJson(rulesDomainPath) : null,
    regulatory_agenda: existsSync(regulatoryAgendaPath) ? readJson(regulatoryAgendaPath) : null,
    meetings_domain: existsSync(meetingsDomainPath) ? readJson(meetingsDomainPath) : null,
    money_open: existsSync(moneyOpenPath) ? readJson(moneyOpenPath) : null,
    procurement_browse: existsSync(procurementBrowsePath)
      ? readProcurementBrowsePopulation(procurementBrowsePath)
      : null,
    cross_spine_gate: existsSync(crossSpineGatePath) ? readJson(crossSpineGatePath) : null,
    authority_procurement: authorityRows.length
      ? { ...procurementBrowse, open_as_of: procurementBrowse.generated_at || null, notices: authorityRows }
      : null,
    land_projects: existsSync(landProjectsPath) ? readJson(landProjectsPath) : null,
    land_default: existsSync(join(SITE, "data/land_default_ulurp.json"))
      ? readJson(join(SITE, "data/land_default_ulurp.json"))
      : null,
    zap_bbl: existsSync(join(SITE, "data/zap_bbl_warehouse_lookup.json"))
      ? readJson(join(SITE, "data/zap_bbl_warehouse_lookup.json"))
      : null,
    ocp_awards: existsSync(ocpAwardsPath) ? readJson(ocpAwardsPath) : null,
    publisher_crosswalk: readJson(publisherCrosswalkPath),
    committee_graph: existsSync(join(SITE, "data/committee_graph_lookup.json"))
      ? readJson(join(SITE, "data/committee_graph_lookup.json"))
      : null,
    council_committee_proceedings: existsSync(join(SITE, "data/council_committee_proceedings.json"))
      ? readJson(join(SITE, "data/council_committee_proceedings.json"))
      : defaultProceedings,
    governing_body_proceedings: existsSync(join(SITE, "data/governing_body_proceedings.json"))
      ? readJson(join(SITE, "data/governing_body_proceedings.json"))
      : defaultGoverningProceedings,
    meeting_outcomes: existsSync(join(SITE, "data/meeting_outcomes_snapshot.json"))
      ? readJson(join(SITE, "data/meeting_outcomes_snapshot.json"))
      : null,
    budget_register: budgetRegister,
  };
}

/**
 * The retained community board budget register: its header, every board
 * document, and the board display names the agency surface names them by.
 *
 * A failure is carried forward as a state rather than swallowed, so an agency
 * page whose register could not be read says that instead of showing an empty
 * list that would read as "no district asked this agency for anything".
 */
function readBudgetRegister() {
  const indexPath = join(SITE, "data/community_board_budget_register.json");
  const lookupPath = join(SITE, "data/community_board_constellation_lookup.json");
  try {
    const index = readJson(indexPath);
    const documents = (index.boards || []).map((entry) => (
      readJson(join(SITE, "data/community_board_budget_register", `${entry.board_id}.json`))
    ));
    const lookup = existsSync(lookupPath) ? readJson(lookupPath) : { by_id: {} };
    const boardNames = Object.fromEntries(
      Object.entries(lookup.by_id || {}).map(([boardId, row]) => [boardId, row?.display_name || boardId]),
    );
    return { index, documents, boardNames };
  } catch (error) {
    return { index: { error: `community_board_budget_register unreadable: ${error.message}` }, documents: [], boardNames: {} };
  }
}

function boroughOfficeSourcesFor(id, sources) {
  if (id !== BROOKLYN_OFFICE_CANONICAL_ID) return null;
  const meetings = sources.meetings_domain?.meetings
    || sources.meetings_domain?.rows
    || sources.meetings_domain
    || [];
  const meetingList = Array.isArray(meetings) ? meetings : [];
  const wanted = new Set(SPECIMEN_OFFICE_NOTICE_IDS);
  return {
    publisherRow: sources.publisher_crosswalk?.entries?.[id] || null,
    meetings: meetingList.filter((row) => wanted.has(String(row?.request_id || "").trim())),
    appointmentRecords: sources.borough_office_appointments || [],
    generatedAt: sources.generated_at || sources.publisher_crosswalk?.generated_at,
  };
}

function committeeRoleSourcesFor(id, sources) {
  if (id !== "city-council") return null;
  return {
    committeeGraph: sources.committee_graph || null,
    proceedings: sources.council_committee_proceedings || defaultProceedings,
    meetingOutcomes: sources.meeting_outcomes || null,
    generatedAt: sources.committee_graph?.generated_at,
  };
}

function governingBodySourcesFor(id, sources) {
  if (![NYCHA_CANONICAL_ID, BERS_ROUTE_ID, BERS_CROSSWALK_ID].includes(id)) return null;
  const entries = sources.publisher_crosswalk?.entries || {};
  return {
    proceedings: sources.governing_body_proceedings || defaultGoverningProceedings,
    publisherRow: entries[id] || null,
    publisherById: {
      [NYCHA_CANONICAL_ID]: entries[NYCHA_CANONICAL_ID] || null,
      [BERS_CROSSWALK_ID]: entries[BERS_CROSSWALK_ID] || null,
    },
    generatedAt: sources.generated_at || sources.publisher_crosswalk?.generated_at,
  };
}

/**
 * Every retained row that names a reviewed party, not a named specimen.
 *
 * The previous selection looked up one project id and one EPIN, so the role
 * edges only ever described those two records. Selecting by the reviewed party
 * field instead is what makes the mapping general: any retained contract whose
 * vendor and agency fields are reviewed spellings, and any retained project
 * whose applicant field is one, mints the same typed role.
 */
function developmentRoleSourcesFor(id, sources) {
  const institutions = new Set(CIVIC_INSTITUTION_PARTY_SPELLINGS.map((entry) => entry.canonical_id));
  if (!institutions.has(id)) return null;
  const landRows = sources.land_default?.projects || sources.land_default?.rows || [];
  const zapRows = sources.land_projects?.rows || sources.land_projects?.projects || [];
  const projects = [...landRows, ...zapRows].filter((row) =>
    civicInstitutionIdForPartyValue("primary_applicant", row?.primary_applicant));
  const procurements = (sources.procurement_browse?.rows || []).filter((row) =>
    civicInstitutionIdForPartyValue("vendor_name", row?.vendor_name)
    && civicInstitutionIdForPartyValue("agency_name", row?.agency_name));
  const meetings = sources.meetings_domain?.meetings || sources.meetings_domain?.rows || sources.meetings_domain || [];
  const meetingList = Array.isArray(meetings) ? meetings : [];
  const boroughBoardMeeting = meetingList.find((row) => String(row?.request_id || "").trim() === BOROUGH_BOARD_NOTICE_ID) || null;
  const bblRows = sources.zap_bbl?.rows || sources.zap_bbl?.projects || (Array.isArray(sources.zap_bbl) ? sources.zap_bbl : []);
  const projectIds = new Set(projects.map((row) => String(row?.project_id || "").trim()).filter(Boolean));
  const projectBblsById = {};
  for (const row of bblRows) {
    const projectId = String(row?.project_id || "").trim();
    if (!projectId || !projectIds.has(projectId) || !Array.isArray(row?.bbls)) continue;
    projectBblsById[projectId] = row.bbls;
  }
  return {
    projects,
    procurements,
    // The PASSPort master row's retained observation is the one hydrated
    // snapshot this build carries; every other row cites its own retained ref.
    procurementObservations: procurements
      .filter((row) => (row.source_observation_refs || []).includes(SBS_MASTER_SOURCE_REF))
      .map((row) => ({
        source_observation_ref: SBS_MASTER_SOURCE_REF,
        source_system: "passport_public_contracts",
        snapshot: {
          epin: row.pin,
          agency: row.agency_name,
          vendor: row.vendor_name,
          title: row.short_title,
        },
        ingested_at: row.start_date,
      })),
    boroughBoardMeeting,
    projectBblsById,
  };
}

/**
 * Capacity groups whose preview, count, and Browse destination are one query.
 *
 * Each capacity runs against the payload its own Browse route reads, so a
 * reader who follows "Browse all" lands on the same set the profile counted.
 */
function recordCapacityViewFor({ identity, roleBag, displayName, sources }) {
  const payloadFor = (facet) => {
    if (facet === "contracts") {
      const rows = sources.procurement_browse?.rows || [];
      return rows.length
        ? { ...sources.procurement_browse, notices: rows, open_as_of: sources.procurement_browse?.generated_at || null }
        : null;
    }
    if (facet === "zoning") return sources.land_default || null;
    return null;
  };
  return buildInstitutionRecordCapacityView({
    canonicalId: identity.canonical_id,
    displayName,
    roleBag,
    browseContractFor: (group, { limit }) => {
      const payload = payloadFor(group.browse_facet);
      if (!payload) return null;
      const contract = buildAgencyCapacityBrowseContract({
        identity,
        capacityId: group.capacity_id,
        payload,
        limit,
      });
      if (!contract) return null;
      // The same query again, unbounded, purely to learn which records the
      // destination actually carries. The preview is then a prefix of what
      // "Browse all" shows, never a different set.
      const scoped = buildAgencyCapacityBrowseContract({
        identity,
        capacityId: group.capacity_id,
        payload,
        limit: Math.max(1, Number(contract.total) || 1),
      });
      const route = BROWSE_FACETS[group.browse_facet]?.route || "";
      return {
        total: contract.total,
        record_refs: new Set((scoped?.rows || []).map((row) => (
          group.browse_facet === "zoning"
            ? `project:${String(row?.project_id || "").trim()}`
            : String(row?.procurement_id || "").trim()
        )).filter((ref) => ref && ref !== "project:")),
        universe: group.browse_facet === "contracts" ? "registered and awarded" : "active projects",
        asOf: contract.asOf || null,
        href: route ? canonicalizeBrowseUrl(`${route}?${contract.search.toString()}`) : null,
      };
    },
  });
}

function agencySourceIdentity(id, name, publisherRows) {
  const routed = reconcileAgencyIdentity(id, publisherRows);
  if (routed.route_classification) return routed;
  const named = reconcileAgencyIdentity(name || id, publisherRows);
  return named.matched ? named : routed;
}

function mergeDomainBlocks(blocks) {
  const present = blocks.filter(Boolean);
  if (!present.length) return null;
  const objects = [];
  const seen = new Set();
  for (const block of present) {
    for (const object of Array.isArray(block?.objects) ? block.objects : []) {
      const key = [object?.subject_ref, object?.link_type, object?.request_id, object?.contract_id].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      objects.push(object);
    }
  }
  const matched = present.some((block) => block?.status === "matched");
  const pending = present.some((block) => block?.status === "not_yet_ingested");
  return {
    ...present[0],
    status: matched ? "matched" : (pending ? "not_yet_ingested" : "empty"),
    gap_class: matched ? null : (present.find((block) => block?.gap_class)?.gap_class || "empty_in_corpus"),
    note: matched ? null : (present.find((block) => block?.note)?.note || null),
    objects,
    count: objects.length || Math.max(0, ...present.map((block) => Number(block?.count) || 0)),
  };
}

function mergeIntelligenceDossiers(dossiers, identity) {
  const ref = `agency:id:${identity.canonical_id}`;
  const domains = {};
  const domainIds = new Set(dossiers.flatMap((dossier) => Object.keys(dossier?.domains || {})));
  for (const domain of domainIds) {
    domains[domain] = mergeDomainBlocks(dossiers.map((dossier) => dossier?.domains?.[domain]));
  }
  const links = [];
  const seenLinks = new Set();
  for (const dossier of dossiers) {
    const oldRef = dossier?.root?.ref;
    for (const link of Array.isArray(dossier?.links) ? dossier.links : []) {
      const normalized = {
        ...link,
        from: link?.from === oldRef ? ref : link?.from,
        to: link?.to === oldRef ? ref : link?.to,
      };
      const key = [normalized.type, normalized.from, normalized.to, normalized.method].join("|");
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      links.push(normalized);
    }
  }
  return {
    ...dossiers[0],
    root: {
      ...(dossiers[0]?.root || {}),
      ref,
      id: `id:${identity.canonical_id}`,
      canonical_id: identity.canonical_id,
      canonical_name: identity.canonical_name,
      display_name: identity.canonical_name,
    },
    domains,
    links,
  };
}

function reconcileIntelligence(intelligence, publisherRows) {
  if (!intelligence?.by_ref) return intelligence;
  const grouped = new Map();
  const byRef = {};
  for (const [ref, dossier] of Object.entries(intelligence.by_ref)) {
    const match = ref.match(/^agency:id:(.+)$/);
    if (!match) {
      byRef[ref] = dossier;
      continue;
    }
    const identity = agencySourceIdentity(
      match[1],
      dossier?.root?.canonical_name || dossier?.root?.display_name,
      publisherRows,
    );
    const canonicalRef = `agency:id:${identity.canonical_id}`;
    if (!grouped.has(canonicalRef)) grouped.set(canonicalRef, { identity, dossiers: [] });
    grouped.get(canonicalRef).dossiers.push(dossier);
  }
  for (const [ref, group] of grouped) {
    byRef[ref] = mergeIntelligenceDossiers(group.dossiers, group.identity);
  }
  return {
    ...intelligence,
    by_ref: byRef,
    by_subject_ref: { ...(intelligence.by_subject_ref || {}), ...byRef },
  };
}

function reconcileCertification(certification, publisherRows) {
  if (!certification) return certification;
  const identityBySourceId = new Map();
  for (const row of Array.isArray(certification.by_agency) ? certification.by_agency : []) {
    identityBySourceId.set(
      String(row?.agency_id || ""),
      agencySourceIdentity(row?.agency_id, row?.agency_name, publisherRows),
    );
  }
  const edges = [];
  const seenEdges = new Set();
  for (const edge of Array.isArray(certification.edges) ? certification.edges : []) {
    const match = String(edge?.to || "").match(/^agency:id:(.+)$/);
    if (!match) {
      edges.push(edge);
      continue;
    }
    const identity = identityBySourceId.get(match[1]) || agencySourceIdentity(match[1], null, publisherRows);
    const to = `agency:id:${identity.canonical_id}`;
    const normalized = {
      ...edge,
      to,
      id: `${edge.from}|${to}`,
    };
    const key = [normalized.type, normalized.from, normalized.to].join("|");
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push(normalized);
  }
  const rowsById = new Map();
  for (const row of Array.isArray(certification.by_agency) ? certification.by_agency : []) {
    const identity = identityBySourceId.get(String(row?.agency_id || ""));
    const id = identity.canonical_id;
    if (!rowsById.has(id)) {
      rowsById.set(id, {
        ...row,
        ref: `agency:id:${id}`,
        agency_id: id,
        agency_name: identity.canonical_name,
        edge_refs: [],
      });
    }
  }
  for (const [id, row] of rowsById) {
    const ref = `agency:id:${id}`;
    const agencyEdges = edges.filter((edge) => edge?.to === ref && edge?.type === "certified_to_agency");
    row.edge_count = agencyEdges.length;
    row.edge_refs = agencyEdges.map((edge) => edge.id);
  }
  return { ...certification, edges, by_agency: [...rowsById.values()] };
}

export function reconcileAgencyConstellationSources(sources, publisherRows = publisherAgencyRows(sources?.publisher_crosswalk)) {
  return {
    ...sources,
    publisher_agency_rows: publisherRows,
    intelligence: reconcileIntelligence(sources?.intelligence, publisherRows),
    certification: reconcileCertification(sources?.certification, publisherRows),
  };
}

export function candidateAgencyIds(sources, previouslyPublished = new Set()) {
  const ids = new Set(Object.keys(AGENCY_GROUPS).map((name) =>
    reconcileAgencyIdentity(name, sources.publisher_agency_rows).canonical_id));
  for (const ref of Object.keys(sources.intelligence?.by_ref || {})) {
    const match = String(ref).match(/^agency:id:(.+)$/);
    if (match) ids.add(reconcileAgencyIdentity(match[1], sources.publisher_agency_rows).canonical_id);
  }
  for (const row of sources.certification?.by_agency || []) {
    if (row?.agency_id) ids.add(reconcileAgencyIdentity(row.agency_id, sources.publisher_agency_rows).canonical_id);
  }
  for (const agencyId of Object.keys(sources.fiscal_context?.by_agency || {})) {
    ids.add(reconcileAgencyIdentity(agencyId, sources.publisher_agency_rows).canonical_id);
  }
  for (const row of sources.authority_procurement?.notices || []) {
    for (const ref of Array.isArray(row?.entity_refs_all) ? row.entity_refs_all : []) {
      const match = String(ref).match(/^agency:id:(.+)$/);
      if (match) ids.add(reconcileAgencyIdentity(match[1], sources.publisher_agency_rows).canonical_id);
    }
    if (row?.agency_name) ids.add(reconcileAgencyIdentity(row.agency_name, sources.publisher_agency_rows).canonical_id);
  }
  for (const demo of DEMO_IDS) ids.add(reconcileAgencyIdentity(demo, sources.publisher_agency_rows).canonical_id);
  for (const corrected of CORRECTED_IDENTITY_IDS) ids.add(corrected);
  // Agencies already in the committed lookup stay candidates even when they are
  // absent from AGENCY_GROUPS and the current EI/certification windows (e.g.
  // Charter Revision Commission, Rent Guidelines Board). Retention below then
  // keeps their directory entries when matched categories empty.
  for (const id of previouslyPublished) ids.add(id);
  return [...ids].sort();
}

function activeAgencySources(sources) {
  const rows = new Map();
  for (const [ref, dossier] of Object.entries(sources.intelligence?.by_ref || {})) {
    const match = String(ref).match(/^agency:id:(.+)$/);
    if (!match) continue;
    const active = Object.values(dossier?.domains || {}).some((domain) =>
      domain?.status === "matched" && (Number(domain?.count) > 0 || domain?.objects?.length));
    if (!active) continue;
    rows.set(match[1], {
      source_id: match[1],
      names: [dossier?.root?.canonical_name || dossier?.root?.display_name].filter(Boolean),
      sources: ["entity_intelligence"],
    });
  }
  for (const row of sources.certification?.by_agency || []) {
    if (!row?.agency_id || !(Number(row.edge_count) > 0)) continue;
    const current = rows.get(row.agency_id) || { source_id: row.agency_id, names: [], sources: [] };
    current.names = [...new Set([...current.names, row.agency_name].filter(Boolean))];
    current.sources = [...new Set([...current.sources, "exam_certification"])];
    rows.set(row.agency_id, current);
  }
  // No source names these today, and the report does not say that one does.
  for (const row of sources.published_redirects || []) {
    if (!rows.has(row.source_id)) rows.set(row.source_id, { source_id: row.source_id, names: [row.source_name], sources: [] });
  }
  return [...rows.values()].sort((left, right) => left.source_id.localeCompare(right.source_id));
}

export function buildAgencyRouteIdentityReport(rawSources, publisherRows, generatedAt = "unknown") {
  const publisherIds = new Set(publisherRows.map((row) => row.canonical_id));
  const decisions = new Map(AGENCY_ROUTE_CLASSIFICATIONS.map((row) => [row.source_id, row]));
  // Route identity is the residual over the durable intelligence/certification
  // census. Browse snapshots drive category membership, but must not make a
  // previously reviewed route disappear merely because its current open
  // snapshot is empty.
  const identitySources = { ...rawSources, money_open: null, todayISO: mandateVintage(rawSources) };
  const cases = activeAgencySources(rawSources)
    .filter((row) => !publisherIds.has(row.source_id))
    // The residual is defined over public constellation candidates, not every
    // tentative agency root in the wider intelligence artifact. Explicitly
    // reviewed cases stay in the census even after their resolver collapses.
    .filter((row) => decisions.has(row.source_id)
      || (buildAgencyConstellationView(row.source_id, identitySources)?.summary?.matched_categories || 0) > 0)
    .map((row) => {
      const decision = decisions.get(row.source_id);
      const identity = agencySourceIdentity(row.source_id, row.names[0], publisherRows);
      const classification = decision?.classification
        || (publisherIds.has(identity.canonical_id) ? "alias_to_canonical" : "unresolved");
      return {
        ...row,
        classification,
        canonical_id: identity.canonical_id,
        canonical_name: identity.canonical_name,
        canonical_path: `/agencies/${identity.canonical_id}/`,
        redirect_from: classification === "alias_to_canonical" ? `/agencies/${row.source_id}/` : null,
        basis: decision?.basis || "no exact publisher-crosswalk identity",
      };
    });
  const counts = Object.fromEntries(
    ["alias_to_canonical", "legitimate_non_crosswalk_entity", "unresolved"]
      .map((classification) => [classification, cases.filter((row) => row.classification === classification).length]),
  );
  const collapsed = new Map();
  for (const row of cases.filter((entry) => entry.classification === "alias_to_canonical")) {
    if (!collapsed.has(row.canonical_id)) collapsed.set(row.canonical_id, []);
    collapsed.get(row.canonical_id).push(row.source_id);
  }
  const aliases = cases
    .filter((row) => row.classification === "alias_to_canonical")
    .map((row) => ({ from: row.redirect_from, to: row.canonical_path, source_id: row.source_id, canonical_id: row.canonical_id }));
  const publisherCollisions = agencyPublisherCollisions(publisherRows);
  return {
    schema: "cityscroll.agency_route_identity_report.v1",
    generated_at: generatedAt,
    method: "exact_publisher_crosswalk_with_reviewed_route_dispositions_v1",
    publisher_canonical_count: publisherIds.size,
    constellation_only_source_count: cases.length,
    classification_counts: counts,
    cases,
    aliases,
    collisions: {
      ambiguous_publisher_keys: publisherCollisions,
      collapsed_route_groups: [...collapsed.entries()]
        .filter(([, sourceIds]) => sourceIds.length > 1)
        .map(([canonical_id, source_ids]) => ({ canonical_id, source_ids: source_ids.sort() })),
    },
    policy: "Only exact publisher variants and reviewed aliases collapse. Ambiguous and external bodies remain separate.",
  };
}

export function buildAgencyConstellationMaterialization(sources = loadSources()) {
  // Stable across rebuilds when inputs are unchanged (deploy --check gate).
  // D1 publication compares this composite per named source when producers emit
  // `name=vintage` tokens via tools/lib/keyed_watermark.mjs; the legacy anonymous
  // sorted join remains valid and is treated as a source-set change when stamps
  // appear or disappear without a shared-source regression.
  const agencyLobbyingFunding = existsSync(join(SITE, "data/agency_lobbying_funding_by_agency.json"))
    ? readJson(join(SITE, "data/agency_lobbying_funding_by_agency.json"))
    : null;
  const generatedAt = [
    sources.intelligence?.generated_at,
    sources.certification?.generated_at,
    sources.obligations?.generated_at,
    sources.process_conformance?.generated_at,
    sources.money_open?.generated_at,
    sources.money_open?.open_as_of,
    sources.procurement_browse?.generated_at,
    sources.meetings_domain?.retrieved_at,
    sources.ocp_awards?.materialized_at,
    sources.passport_graph?.observed_on,
    sources.passport_graph?.published_graph?.selected_rows,
    sources.fiscal_context?.generated_at,
    sources.authority_procurement?.generated_at,
    lobbyingFundingStamp(agencyLobbyingFunding),
  ].filter(Boolean).sort().join("|") || "unknown";
  const oversightPath = join(SITE, "data/procurement_oversight_indicators.json");
  sources.procurement_oversight = existsSync(oversightPath) ? readJson(oversightPath) : null;
  const publisherRows = publisherAgencyRows(sources.publisher_crosswalk);
  const vendorRollups = buildAgencyVendorRollups(sources.ocp_awards?.rows || [], {
    asOf: sources.ocp_awards?.materialized_at,
    publisherRows,
    limit: 8,
  });
  vendorRollups.lobbying_vendor_stems = readLobbyingVendorStems();
  const previouslyPublished = previouslyPublishedAgencyIds();
  sources.published_redirects = publishedRedirects({
    report: existsSync(IDENTITY_REPORT) ? readJson(IDENTITY_REPORT) : null,
    pageIds: previouslyPublished,
  });
  const identityReport = buildAgencyRouteIdentityReport(sources, publisherRows, generatedAt);
  const reconciledSources = reconcileAgencyConstellationSources(sources, publisherRows);
  const byId = {};
  const documents = [];

  for (const id of candidateAgencyIds(reconciledSources, previouslyPublished)) {
    const view = buildAgencyConstellationView(id, {
      ...reconciledSources,
      vendor_rollups: vendorRollups,
      fiscal_context: sources.fiscal_context,
      procurement_browse: sources.procurement_browse,
      native_procurements: sources.procurement_browse,
      authority_procurement: sources.authority_procurement,
      generated_at: generatedAt,
      todayISO: mandateVintage(sources),
    });
    if (!view) continue;
    const fundingEntry = agencyLobbyingFunding?.agencies?.[id];
    if (fundingEntry) view.lobbying_funding = fundingEntry;
    const budgetRequests = agencyBudgetRequestsForAgency(
      sources.budget_register?.index,
      sources.budget_register?.documents,
      id,
      { boardNames: sources.budget_register?.boardNames },
    );
    // Only an agency the register actually names carries the section. An agency
    // no board addressed is not told that as a finding about itself; the
    // register's own board pages already say what it holds.
    if (budgetRequests && budgetRequests.state !== "none_recorded") view.budget_requests = budgetRequests;
    const identity = reconcileAgencyIdentity(id, publisherRows);
    view.route_identity_report = identityReport;
    view.identity_evidence = buildAgencyIdentityEvidence({
      identity,
      publisherRow: sources.publisher_crosswalk?.entries?.[id] || null,
      view,
      generatedAt,
      developmentRoleSources: developmentRoleSourcesFor(id, sources),
      accountabilitySources: accountabilitySourcesFromLookup(sources.obligations),
      committeeRoleSources: committeeRoleSourcesFor(id, sources),
      boroughOfficeSources: boroughOfficeSourcesFor(id, sources),
      governingBodySources: governingBodySourcesFor(id, sources),
    });
    const developmentRoleSources = developmentRoleSourcesFor(id, sources);
    // Set only when a capacity actually resolves. An always-present `null`
    // would rewrite every agency's committed artifact for a field none of them
    // carry a value for.
    const roleBag = developmentRoleSources
      ? developmentRolesForInstitution(identity.canonical_id, developmentRoleSources)
      : null;
    const recordCapacities = roleBag
      ? recordCapacityViewFor({ identity, displayName: view.display_name, roleBag, sources })
      : null;
    if (recordCapacities) view.record_capacities = recordCapacities;
    // The flat per-record index the ordinary category rows read. An institution
    // whose only capacity is a per-record one (a contracting agency) still gets
    // it, so its own contract rows say what it did there.
    const capacityIndex = roleBag
      ? institutionRecordCapacityIndex(institutionRecordCapacities(identity.canonical_id, roleBag, {
        displayName: view.display_name,
      }))
      : [];
    if (capacityIndex.length) view.record_capacity_rows = capacityIndex;
    // Keep pages for agencies with at least one matched category, demos, reviewed
    // identity corrections, and agencies already published in the committed
    // lookup whose only rolling-window category emptied on this refresh.
    if (
      view.summary.matched_categories === 0
      && !alwaysMaterialized(id)
      && !previouslyPublished.has(id)
    ) continue;
    // A denser PASSPort graph can light up unmatched route spellings. Public
    // pages stay on identities the SearchDocument producer can admit.
    const matched = (view.categories || []).filter((category) => category.status === "matched");
    const onlyGraphContracts = matched.length > 0
      && matched.every((category) => category.id === "contracts" && category.method === "passport_ei_graph_v1");
    if (
      !alwaysMaterialized(id)
      && !ACCEPTED_IDENTITY_CLASSIFICATIONS.has(identity.route_classification)
      && onlyGraphContracts
    ) {
      continue;
    }
    byId[id] = {
      subject_ref: view.subject_ref,
      display_name: view.display_name,
      path: view.path,
      identity_evidence: {
        schema: view.identity_evidence?.schema || null,
        institution_ref: view.identity_evidence?.institution?.id || null,
        status: view.identity_evidence?.status || "unknown",
        source_observation_count: view.identity_evidence?.coverage?.source_observation_count || 0,
      },
      matched_categories: view.summary.matched_categories,
      categories: Object.fromEntries(
        view.categories.map((category) => [category.id, {
          status: category.status,
          count: category.count,
          method: category.method,
        }]),
      ),
      fiscal_context_status: view.fiscal_context?.status || "unknown",
      fiscal_context_method: view.fiscal_context?.provenance?.join_method || null,
      edge_summary: view.edge_summary,
      top_vendors: view.categories.find((category) => category.id === "vendors")?.items || [],
    };
    const deferredDataHref = `/agencies/${id}/relationships.json`;
    const deferredViewHref = `/agencies/${id}/relationships-data.json`;
    documents.push([
      join(SITE, "agencies", id, "index.html"),
      renderAgencyConstellationDocument(view, {
        deferredDataHref,
        deferredViewHref,
        publisherRow: sources.publisher_crosswalk?.entries?.[id] || null,
      }),
    ]);
    documents.push([
      join(SITE, "agencies", id, "relationships.json"),
      `${JSON.stringify({
        schema: "cityscroll.agency_relationships.v1",
        subject_ref: view.subject_ref,
        generated_at: generatedAt,
        html: renderAgencyConstellationDeferredFragment(view),
        view_href: deferredViewHref,
      })}\n`,
    ]);
    documents.push([
      join(SITE, "agencies", id, "relationships-data.json"),
      `${JSON.stringify({
        schema: "cityscroll.agency_relationships_data.v1",
        subject_ref: view.subject_ref,
        generated_at: generatedAt,
        view,
      }, (key, value) => (DEFERRED_VIEW_OMITTED_KEYS.has(key) ? undefined : value))}\n`,
    ]);
  }

  for (const board of REVIEWED_BOROUGH_BOARDS) {
    documents.push([
      join(SITE, "agencies", `${board.borough_slug}-borough-board`, "index.html"),
      renderBoroughBoardDocument(board),
    ]);
  }

  const lookup = {
    schema: AGENCY_CONSTELLATION_SCHEMA,
    method: AGENCY_CONSTELLATION_METHOD,
    er_match_basis: AGENCY_CONSTELLATION_ER_BASIS,
    generated_at: generatedAt,
    iteration: "v1",
    demo_ids: [...DEMO_IDS],
    agency_count: Object.keys(byId).length,
    multi_category_count: Object.values(byId).filter((row) => row.matched_categories >= 2).length,
    verified_demo: "agency:id:parks-and-recreation",
    aliases: Object.fromEntries(identityReport.aliases.map((row) => [row.source_id, row.canonical_id])),
    by_id: byId,
    provenance: {
      intelligence_generated_at: sources.intelligence?.generated_at || null,
      certification_generated_at: sources.certification?.generated_at || null,
      obligations_generated_at: sources.obligations?.generated_at || null,
      process_conformance_generated_at: sources.process_conformance?.generated_at || null,
      vendor_rollup_as_of: vendorRollups.as_of,
      vendor_rollup_window_start: vendorRollups.window_start,
      passport_graph_observed_on: sources.passport_graph?.observed_on || null,
      passport_graph_selected_rows: sources.passport_graph?.published_graph?.selected_rows || 0,
      fiscal_context_generated_at: sources.fiscal_context?.generated_at || null,
      note: "Precomputed last-known-good rollup over entity-intelligence, exam certification edges, 12-month vendor awards, mandates, process-conformance expected-vs-observed, and the sharded PASSPort EI graph.",
    },
  };

  return { lookup, documents, identityReport };
}

// The freshness contract covers committed artifacts only. Per-agency index.html is a
// gitignored build/deploy artifact (see the module header), so a clean checkout has none
// and its absence is not drift. Comparing it would only pass on a machine that had
// already run a write-mode build.
/**
 * View keys the deferred-data artifact does not carry.
 *
 * `route_identity_report` is a whole-build report that would be repeated once
 * per agency. `budget_requests` is the community board budget request reading,
 * which the document already renders itself, ahead of the reader: repeating
 * every district's requests here would add hundreds of kilobytes to the
 * deferred artifact of every agency that answers one, for a section nothing
 * fetches this file to draw.
 */
const DEFERRED_VIEW_OMITTED_KEYS = new Set(["route_identity_report", "budget_requests"]);

const STALE_REPORT_LIMIT = 20;

export function isCommittedAgencyArtifact(path) {
  return path === LOOKUP || path === IDENTITY_REPORT || basename(path) === "relationships.json";
}

// Pure comparison: what the committed tree would have to change to match the builder.
// Takes expected [absolutePath, content] pairs so a test can reconcile a synthetic tree
// without touching the working copy.
//
// Documents the builder does not emit are deliberately not reported. A route directory
// may exist as a reviewed route alias that this builder never materializes (the agency
// source-identity contract counts those directories), so treating "not emitted" as drift
// would delete a live route.
export function findStaleAgencyArtifacts({ expected, rootDir = ROOT }) {
  const stale = [];
  for (const [path, content] of expected) {
    const missing = !existsSync(path);
    if (!missing && readFileSync(path, "utf8") === content) continue;
    stale.push({ path, repoPath: relative(rootDir, path), reason: missing ? "missing" : "differs", content });
  }
  return stale;
}

export function writeAgencyConstellationArtifacts({ check = false } = {}) {
  const { lookup, documents, identityReport } = buildAgencyConstellationMaterialization();
  const everything = [
    [LOOKUP, `${JSON.stringify(lookup, null, 2)}\n`],
    [IDENTITY_REPORT, `${JSON.stringify(identityReport, null, 2)}\n`],
    ...documents,
  ];
  const stalePaths = findStaleAgencyArtifacts({
    expected: everything.filter(([path]) => isCommittedAgencyArtifact(path)),
  });

  if (!check) {
    // Write mode also materializes the gitignored HTML and R2 publication inputs.
    for (const [path, content] of everything) {
      if (existsSync(path) && readFileSync(path, "utf8") === content) continue;
      // determinism-lint: allow write non-check materialization output
      mkdirSync(dirname(path), { recursive: true });
      // determinism-lint: allow write non-check materialization output
      writeFileSync(path, content);
    }
  }

  const stale = stalePaths.length;
  if (check && stale) {
    console.error(`${stale} agency constellation artifact(s) are stale; rebuild with node tools/build_agency_constellation_documents.mjs`);
    for (const entry of stalePaths.slice(0, STALE_REPORT_LIMIT)) {
      console.error(`  ${entry.reason}: ${entry.repoPath}`);
    }
    if (stale > STALE_REPORT_LIMIT) {
      console.error(`  ... and ${stale - STALE_REPORT_LIMIT} more`);
    }
    process.exit(1);
  }

  console.log(
    check
      ? `Agency constellation documents are current (${documents.length} pages, ${lookup.agency_count} agencies)`
      : `Agency constellation documents built (${documents.length} pages, ${lookup.agency_count} agencies)`,
  );
  return { lookup, documents, stale, stalePaths };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeAgencyConstellationArtifacts({ check: process.argv.includes("--check") });
}
