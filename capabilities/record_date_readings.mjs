// The questions the data health page asks of the connector's own tools and
// live fenced release heads, so the page and the serving layer read the same
// dates. Each entry names the kinds of record it is expected to date, which the
// page still lists when that source cannot be checked.

import { communityBoardsReadOn } from "../site/community_board_reads.mjs";
import { examsRead } from "./exams.mjs";
import { ORGANIZATION_KINDS } from "./record_dates.mjs";

const reading = (id, tool, args, kinds) => Object.freeze({ id, tool, arguments: Object.freeze(args), kinds: Object.freeze(kinds) });
// An answer that comes in pages is asked for all of them, and a kind takes its oldest date.
const pagedReading = (id, tool, pages, kinds) => Object.freeze({ ...reading(id, tool, pages[0], kinds), pages: Object.freeze(pages.map((page) => Object.freeze(page))) });
const groupReading = (id, group, members) => Object.freeze({
  id,
  group,
  members: Object.freeze({ ...members }),
  kinds: Object.freeze(Object.values(members)),
});
// Datasets published on their own, outside a release group. The release is named
// by the time its source was read.
const datasetReading = (id, datasets) => Object.freeze({ id, datasets: Object.freeze({ ...datasets }), kinds: Object.freeze(Object.values(datasets)) });

/** The day each slow-moving table was last asked whether it changed, written by the jobs that ask. */
export const SOURCE_CHECKS_PATH = "/data/city-table-checks.json";
/** The rows dated by that day, and the name the file gives each source. */
export const SOURCE_CHECKS = Object.freeze({
  certificates_of_occupancy: "dob-cofo-lookup",
  tax_lien_sales: "tax-lien-sale-bbl",
  inclusionary_housing: "mih-project-lookup",
  exam_certifications: "exam-certification-constellation",
  lobbying_reports: "official-lobby-influence-lookup",
  council_funding: "agency-lobbying-funding",
  legal_code: "legal-code",
  council_committee_memberships: "official-committee-memberships-lookup",
  borough_president_recommendations: "ulurp-recommendations-lookup",
  environmental_designations: "e-designation-project-digest",
  later_housing: "later-housing-activity",
  neighborhoods: "neighborhood-gazetteer",
  procurement_plans: "procurement-planning-payload",
  construction_notice_projects: "capital-project-beside-a-notice",
  open_contract_addresses: "open-contract-addresses",
});

const agencyPart = (document) => Object.values(document.agencies || {})[0]?.as_of ?? {};
/**
 * The rows built from several sources. Each source has its own schedule, in hours, and says in the file
 * when it was read. `check` names the published check of a source that is asked more often than it is read.
 */
export const ROW_INPUTS = Object.freeze({
  council_funding: { path: "/data/agency_lobbying_funding_by_agency.json", inputs: [
    { name: "Lobbying reports", read_every_hours: 24, read_at: (doc) => agencyPart(doc).lobbying, check: "agency-lobbying-funding" },
    { name: "Council funding list", read_every_hours: 168, read_at: (doc) => agencyPart(doc).council_funding },
    { name: "Contract awards", read_every_hours: 168, read_at: (doc) => agencyPart(doc).awards },
  ] },
  lobbying_reports: { path: "/data/official_lobby_influence_lookup.json", inputs: [
    { name: "Lobbying reports", read_every_hours: 24, read_at: (doc) => doc.retrieved_at, check: "official-lobby-influence-lookup" },
    { name: "Council funding list", read_every_hours: 168, read_at: (doc) => doc.council_funding_read_at },
  ] },
  agency_finances: { path: "/data/agency_fiscal_context.json", inputs: [
    { name: "Budget Office history", read_every_hours: 24, read_at: (doc) => doc.sources?.fiscal_history?.retrieval_timestamp, check: "agency-fiscal-context" },
    { name: "Registered contracts", read_every_hours: 24, read_at: (doc) => doc.sources?.registered_contracts?.snapshot_date },
    { name: "Payments", read_every_hours: 24, read_at: (doc) => doc.sources?.payments?.snapshot_date },
  ] },
  construction_notice_projects: { path: "/data/procurement_project_context.json", inputs: [
    { name: "City Record notices", read_every_hours: 24, read_at: (doc) => doc.source_scope?.solicitations?.extract_date, check: "capital-project-beside-a-notice" },
    { name: "Registered contracts", read_every_hours: 24, read_at: (doc) => doc.source_scope?.registered_contracts?.observed_on },
    { name: "Capital projects", read_every_hours: 24, read_at: (doc) => doc.source_scope?.capital_projects?.extract_date },
  ] },
  open_contract_addresses: { path: "/data/contract_action_address_locations.json", inputs: [
    { name: "City Record notices", read_every_hours: 24, read_at: (doc) => doc.built_at, check: "open-contract-addresses" },
    { name: "Open contracts", read_every_hours: 24, read_at: (doc) => doc.open_contracts_as_of },
    { name: "Community district boundaries", read_every_hours: 24, read_at: (doc) => doc.boundary_vintage, check: "community-district-boundaries" },
    { name: "Council district boundaries", read_every_hours: 24, read_at: (doc) => doc.boundary_vintage, check: "council-district-boundaries" },
  ] },
});

// Files kept with the site rather than published on their own. Each one says
// inside when its source was read, and the served copy is the one asked. A
// published dataset is named by its id when its release is newer than its contents.
// A third field, where a file has one, is the day its publisher last changed.
const servedPath = (name) => (name.startsWith("/") ? name : `/data/${name.replaceAll("-", "_")}.json`);
const fileReading = (id, files) => Object.freeze({
  id,
  files: Object.freeze(Object.fromEntries(Object.entries(files).map(([kind, [path, field, changed]]) => [kind, Object.freeze({ path: servedPath(path), field, ...(changed ? { changed } : {}) })]))),
  kinds: Object.freeze(Object.keys(files)),
});

// Records a resident reads on a page built from published files, which the connector can hold in a newer or
// older copy of its own. The files date these rows, and the oldest of several files dates its row.
const pageFilesReading = (id, files) => Object.freeze({
  id,
  pageFiles: Object.freeze(Object.fromEntries(Object.entries(files).map(([kind, parts]) => [kind, Object.freeze(parts.map(([path, read]) => Object.freeze({ path, read })))]))),
  kinds: Object.freeze(Object.keys(files)),
});
const meetingsReadAt = (source) => [["/data/shared_meeting_read_model.json", (doc) => ({ read_at: doc.sources?.[source]?.generated_at })]];
// Each board's calendar is read on its own, so the one read longest ago dates them all.
const boardsReadAt = (doc, nowMs) => {
  const { reads, generated_at: builtAt } = doc.sources?.community_board ?? {};
  return reads ? { read_at: communityBoardsReadOn(reads, nowMs), not_read: reads.not_read } : { read_at: builtAt };
};

// The daily check of the registers behind the oversight findings writes one file, with a row for each.
const registerReading = (id, path, registers) => Object.freeze({
  id, path,
  registers: Object.freeze(Object.fromEntries(registers.map((name) => [`register_${name}`, name]))),
  kinds: Object.freeze(registers.map((name) => `register_${name}`)),
});

/** Dated files that are not published on their own. Only the site build holds them. */
export const SITE_BUILD_ONLY = Object.freeze([
  "/data/community_board_minutes_gap.json",
  "/data/contract_action_address_locations.json",
  "/data/procurement_project_context.json",
  "/data/rules_adoption_lag_model.json",
]);

/**
 * Rows dated by a publication whose file the site is also built with: pages can show the copy in the build, so
 * the older of the two dates the row. Files the build does not hold have one copy.
 */
export const BUILT_COPIES = Object.freeze({
  other_meetings: "/data/pdc_calendar.json",
  standards_appeals_hearings: "/data/bsa_calendar.json",
  passport_solicitations: "/data/money_default_open.json",
});
/** Files in both places that do not say when they were read. The daily question to the publisher dates these rows. */
export const UNDATED_BUILT_COPIES = Object.freeze(["environmental_designations", "later_housing", "neighborhoods"]);

// A question that matches nothing dates the whole collection, not one row of it.
const MATCHES_NOTHING = "zzqx zzqx";

export const RECORD_DATE_READINGS = Object.freeze([
  reading("notices", "search_notices", { limit: 1 }, ["notices"]),
  pageFilesReading("meetings", {
    community_board_meetings: [["/data/shared_meeting_read_model.json", boardsReadAt]],
    council_meetings: meetingsReadAt("nyc_legistar_events"),
    hearings: meetingsReadAt("city_record"),
  }),
  groupReading("agency-hearings", "meetings", {
    "oath-trial-calendar": "oath_hearings",
    "pdc-calendar": "other_meetings",
  }),
  groupReading("appeals-hearings", "land_use", { "bsa-calendar": "standards_appeals_hearings" }),
  pageFilesReading("rules", { rules: [["/data/rules_domain_observations.json", (doc) => ({ read_at: doc.retrieved_at })]] }),
  pageFilesReading("exams", { exams: [["/data/staffing_exams.json", examsRead]] }),
  // The land list shows the projects under review before the full catalog, so it reads both files.
  pageFilesReading("land", {
    rezonings: [
      ["/data/land_default_ulurp.json", (doc) => ({ read_at: doc.generated_at })],
      ["/data/land_project_catalog.json", (doc) => ({ read_at: doc.generated_at })],
    ],
    completed_land_projects: [["/data/land_project_catalog.json", (doc) => ({ read_at: doc.materialized_at })]],
  }),
  // The release of this file is dated by the City Record's last change. The file also says when it was read.
  fileReading("property-actions", {
    city_property_actions: ["property-domain-observations", "acquired_at", "source_generated_at"],
  }),
  reading("contracts", "browse_contracts", { query: MATCHES_NOTHING, limit: 1 }, [
    "registered_contracts",
    "passport_contracts",
    "nycha_contracts",
    "award_notices",
  ]),
  groupReading("open-solicitations", "procurement_catalog", {
    "contracts-open": "passport_solicitations",
  }),
  groupReading("contract-payments", "checkbook", {
    "contracts-payments": "contract_payments",
  }),
  reading("contract-totals", "analyze_contracts", { group_by: "agency", measure: "count", limit: 1 }, ["contract_totals"]),
  reading("payments", "get_vendor_payments", { company: "construction" }, ["payments"]),
  reading("vendor-contract-record", "get_vendor_contract_record", { company: "construction" }, ["vendor_contract_record"]),
  reading("bids", "browse_bid_openings", { agency: "DOT", limit: 1 }, ["bid_openings"]),
  reading("capital-projects", "get_capital_project", { project: "RED-366" }, ["capital_projects"]),
  reading("mta-contracts", "get_mta_contracts", { contract: "C3PSC-96-2439" }, ["mta_annual_contracts"]),
  pagedReading("oversight", "get_procurement_oversight", [{}, { offset: 12 }], [
    "oversight_contracts",
    "oversight_contract_lists",
    "oversight_notices",
    "oversight_bids",
    "oversight_bid_documents",
    "oversight_registers",
    "oversight_capital",
    "oversight_property",
    "oversight_audits",
    "oversight_mwbe_reports",
    "oversight_plans",
    "oversight_lobbying",
    "oversight_nonprofits",
  ]),
  registerReading("registers", "/data/register-reads.json", [
    "federal_exclusions", "medicaid_exclusions", "state_debarred", "state_contractor_registry", "state_non_responsible",
    "doing_business", "city_property", "council_funding", "campaign_contributions", "irs_nonprofits", "irs_return_index",
    "lobbying", "tax_lots", "payroll", "state_corporations", "deeds", "nonprofit_returns",
    "bid_documents", "goal_reports", "procurement_plans",
  ]),
  reading("organizations", "browse_organizations", { kind: "agency", limit: 1 }, ORGANIZATION_KINDS),
  groupReading("civic-filings", "civic", {
    "official-cfb-influence": "campaign_committees",
    "official-roll-call-session": "council_votes",
    "community-board-budget-register": "board_budget_requests",
  }),
  groupReading("business-registries", "entity_geo", {
    "irs-eo-bmf-ny": "ny_nonprofits",
    "sbs-certified-businesses": "mwbe_certified_businesses",
    "doing-business": "doing_business_registry",
    "nyc-sca-prequalified-firms": "sca_prequalified_firms",
    "nys-dol-contractor-registry": "state_contractors",
    "dos-entities": "state_entities",
  }),
  groupReading("land-lot-files", "residual_buildings_dob_parcels", {
    "e-designation-project-digest": "environmental_designations",
    "later-housing-activity": "later_housing",
  }),
  groupReading("neighborhood-names", "residual_geography_boundaries", {
    "neighborhood-gazetteer": "neighborhoods",
  }),
  datasetReading("background-files", {
    "dob-cofo-lookup": "certificates_of_occupancy",
    "tax-lien-sale-bbl": "tax_lien_sales",
    "mih-project-lookup": "inclusionary_housing",
    "exam-certification-constellation": "exam_certifications",
    "official-lobby-influence-lookup": "lobbying_reports",
    "agency-lobbying-funding": "council_funding",
    "agency-fiscal-context": "agency_finances",
    "legal-code": "legal_code",
    "official-committee-memberships-lookup": "council_committee_memberships",
    "ulurp-recommendations-lookup": "borough_president_recommendations",
  }),
  datasetReading("plans-and-companies", {
    "procurement-planning-payload": "procurement_plans",
    "entity-intelligence-lookup": "record_link_file",
  }),
  fileReading("site-files", {
    construction_notice_projects: ["/data/procurement_project_context.json", "source_scope.solicitations.extract_date"],
    open_contract_addresses: ["/data/contract_action_address_locations.json", "built_at"],
    board_minutes_check: ["/data/community_board_minutes_gap.json", "as_of"],
    registration_wait_estimate: ["award-registration-dwell-lookup", "generated_at"],
    rule_timing_estimate: ["/data/rules_adoption_lag_model.json", "source.observed_at"],
    property_sale_estimate: ["/data/property_disposition_timing_model.json", "generated_at"],
    land_review_estimate: ["/data/zoning_statistics.json", "generated_at"],
    council_matters: ["legislative-matter-lookup", "generated_at"],
  }),
  Object.freeze({ id: "record-links", store: "record_links", kinds: Object.freeze(["record_links"]) }),
  Object.freeze({ id: "payroll-titles", store: "payroll_titles", kinds: Object.freeze(["payroll_titles"]) }),
  reading("search", "search_federated", { query: MATCHES_NOTHING, limit: 1, scope: ["consultations", "parcels"] }, ["consultations", "parcels"]),
]);
