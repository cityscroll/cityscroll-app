import {
  buildTrackedIssue,
  createTrackedIssueWatchChildren,
  TRACKED_ISSUE_MONITOR_PACK_SCHEMA,
  TRACKED_ISSUE_REGISTRY_SCHEMA,
  TRACKED_ISSUE_REGISTRY_VERSION,
  validateTrackedIssueRegistry as validateTrackedIssueRegistryFor,
} from "../capabilities/issue_portability.mjs";
import { EMMONS_ALIAS_SETS } from "./board_document_issue_slice.mjs";
import { renderTrackedIssuePageHTML } from "./tracked_issue_location.mjs";

export { TRACKED_ISSUE_REGISTRY_SCHEMA, TRACKED_ISSUE_REGISTRY_VERSION };

/** Registry validation with the original Emmons error wording. */
export function validateTrackedIssueRegistry(registry) {
  return validateTrackedIssueRegistryFor(registry, { noun: "Emmons" });
}

/**
 * The reviewed 3218 Emmons tracked-issue canary — a compatibility adapter.
 *
 * The schema-checked builder, registry validation, and watch creation live in
 * `capabilities/issue_portability.mjs`; this module only supplies the Emmons
 * issue, board, anchors, alias sets, events, and monitor targets as inputs,
 * and keeps the original export names and output shape for existing readers.
 *
 * This is a navigation layer: each object below keeps its own canonical
 * identity.  Editorial aliases and issue events never construct or rename a
 * procurement, parcel, meeting, or board record.
 */

export const EMMONS_SHELTER_PACK_ID = "emmons-shelter";
export const EMMONS_SHELTER_SUBJECT_REF = "monitor-pack:emmons-shelter";
export const EMMONS_SHELTER_SCHEMA = TRACKED_ISSUE_MONITOR_PACK_SCHEMA;

export const EMMONS_ANCHORS = Object.freeze({
  procurement_id: "CT107120258801626",
  procurement_ref: "procurement:contract:CT107120258801626",
  pin: "07124E0044001",
  vendor: "BHRAGS HOME CARE CORP",
  board_ref: "community-board:brooklyn-cb-15",
  address: "3218 Emmons Avenue",
  bbl: "3088150590",
});

export const EMMONS_ROUTES = Object.freeze({
  issue: "/following/packs/emmons-shelter/",
  procurement: "/procurements/procurement%3Acontract%3ACT107120258801626",
  board: "/community-boards/brooklyn-cb-15/",
  parcel: "/parcels/3088150590/",
});

function defaultEvents() {
  return [
    { type: "contract_registration", label: "Contract registered", date: "2024-08-28", source_observation_ref: "passport_public_contracts:contract:07124E0044001:5050251", canonical_href: EMMONS_ROUTES.procurement, source_url: "https://a0333-passportpublic.nyc.gov/" },
    { type: "award", label: "Award published", date: "2024-09-05", source_observation_ref: "city_record:20240829105", canonical_href: EMMONS_ROUTES.procurement, source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20240829105" },
    { type: "term", label: "Contract term: October 11, 2023 through June 30, 2026", date: "2023-10-11", source_observation_ref: "passport_public_contracts:contract:07124E0044001:5050251", canonical_href: EMMONS_ROUTES.procurement, source_url: "https://a0333-passportpublic.nyc.gov/" },
    { type: "value", label: "Registered value: $10,869,881", date: "2024-08-28", source_observation_ref: "passport_public_contracts:contract:07124E0044001:5050251", canonical_href: EMMONS_ROUTES.procurement, source_url: "https://a0333-passportpublic.nyc.gov/" },
    { type: "responsible_entity", label: "Department of Homeless Services · BHRAGS HOME CARE CORP", source_observation_ref: "city_record:20240829105", canonical_href: EMMONS_ROUTES.procurement, source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20240829105" },
    { type: "board_document_hit", action_type: "public_comment", label: "CB15 document mention (public comment)", date: "2024-06-18", source_observation_ref: "cb15_minutes:2024-06-18:emmons-alias", canonical_href: EMMONS_ROUTES.board, source_url: "https://www.nyc.gov/site/brooklyncb15/meetings/meetings.page", excerpt: "Retained board material mentions the reviewed shelter aliases; this is not a formal board action." },
    { type: "reported_claim", action_type: "reported_claim", label: "Outside reporting claim (source-attributed)", source_observation_ref: "outside_reporting:emmons-shelter:reviewed", canonical_href: EMMONS_ROUTES.issue, excerpt: "Outside reporting is presented as a reported claim, not as a CityScroll finding." },
  ];
}

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

const EMMONS_COVERAGE = Object.freeze({
  court: "Court activity is not presently acquired by CityScroll; this does not establish whether a case exists.",
  board: "Community Board opposition is not asserted unless a retained formal board action supports it.",
  property: "Property coverage is limited to the bounded parcel observations retained for BBL 3088150590.",
});

const LEGACY_EXTRAS = ["board", "alias_sets", "presentation"];

export function buildEmmonsShelterMonitorPack(input = {}) {
  const anchors = { ...EMMONS_ANCHORS, ...(input.anchors || {}) };
  for (const [key, value] of Object.entries(EMMONS_ANCHORS)) {
    if (text(anchors[key]) !== value) throw new TypeError(`Emmons anchor mismatch: ${key}`);
  }
  const watches = input.watches || [
    { id: "exact-procurement", label: "Exact procurement", lens: "money", filter: { subject_refs_all: [EMMONS_ANCHORS.procurement_ref] } },
    { id: "project-alias-money", label: "Project aliases in Money", lens: "money", filter: { keywords: ["3218 Emmons Avenue Gold Star Inn Comfort Inn Sheepshead Bay shelter"], subject_refs_all: [EMMONS_ANCHORS.procurement_ref] } },
    { id: "cb15-meeting-alias", label: "CB15 meetings and shelter aliases", lens: "meetings", filter: { communityBoard: EMMONS_ANCHORS.board_ref, text_query: { all: ["3218 Emmons Avenue", "Gold Star Inn", "Comfort Inn Sheepshead Bay"] } } },
  ];
  const sourceLinks = [
    { label: "Public contract record", href: "https://a0333-passportpublic.nyc.gov/", source_observation_ref: "passport_public_contracts:contract:07124E0044001:5050251" },
    { label: "City Record award", href: "https://a856-cityrecord.nyc.gov/RequestDetail/20240829105", source_observation_ref: "city_record:20240829105" },
    { label: "Community Board 15 meeting material", href: "https://www.nyc.gov/site/brooklyncb15/meetings/meetings.page", source_observation_ref: "cb15_minutes:2024-06-18:emmons-alias" },
  ];
  const pack = buildTrackedIssue({
    noun: "Emmons",
    issue: { slug: EMMONS_SHELTER_PACK_ID, title: "3218 Emmons shelter tracker", summary: "Known public records connected with 3218 Emmons Avenue." },
    board: { board_id: "brooklyn-cb-15", route: EMMONS_ROUTES.board },
    anchors,
    alias_sets: EMMONS_ALIAS_SETS,
    events: input.events || defaultEvents(),
    watches,
    source_links: sourceLinks,
    location_evidence: { address: anchors.address, bbl: anchors.bbl, method: "curated_exact_anchor", source_observation_ref: "pad_snapshot:3088150590" },
    coverage_statements: { ...EMMONS_COVERAGE },
    routes: EMMONS_ROUTES,
    presentation: {
      identity_line: `Procurement ${anchors.procurement_id} · PIN ${anchors.pin} · ${anchors.vendor} · ${anchors.address} · BBL ${anchors.bbl}`,
      nav_links: [
        { href: EMMONS_ROUTES.procurement, label: "Open canonical procurement" },
        { href: EMMONS_ROUTES.board, label: "Open Community Board 15" },
        { href: EMMONS_ROUTES.parcel, label: "Open parcel" },
      ],
      watch_action_attribute: "data-emmons-create-watches",
    },
  });
  // Legacy readers serialize this object: keep its enumerable shape exactly as
  // before and carry the builder's additions as non-enumerable properties.
  const legacy = { ...pack, coverage: { ...EMMONS_COVERAGE } };
  for (const key of LEGACY_EXTRAS) {
    delete legacy[key];
    Object.defineProperty(legacy, key, { value: pack[key], enumerable: false });
  }
  return legacy;
}

export async function createEmmonsWatchChildren(pack, createChild) {
  const view = pack?.id === EMMONS_SHELTER_PACK_ID ? pack : buildEmmonsShelterMonitorPack(pack);
  return createTrackedIssueWatchChildren(view, createChild);
}

export function renderEmmonsShelterMonitorPack(view = buildEmmonsShelterMonitorPack()) {
  const pack = view.id === EMMONS_SHELTER_PACK_ID && view.presentation ? view : buildEmmonsShelterMonitorPack(view?.id === EMMONS_SHELTER_PACK_ID ? {} : view);
  return renderTrackedIssuePageHTML(pack);
}

export const buildTrackedIssueView = buildEmmonsShelterMonitorPack;
export const renderTrackedIssueHTML = renderEmmonsShelterMonitorPack;
