// The date each connector answer carries: when the source behind it was last read
// successfully, taken from the store that answered. One entry per kind of record.
// When a copy is older than its limit, the answer opens by saying so and links to
// the City's own page.

import { communityBoardsReadOn } from "../site/community_board_reads.mjs";
import { readingDay } from "./reading_day.mjs";

const DAY_MS = 86_400_000;

/** How often each source is read or asked, in hours. */
const HOURLY = 1;
const DAILY = 24;
const TWICE_WEEKLY = 96;
const EVERY_FIVE_DAYS = 120;
const WEEKLY = 168;
const EVERY_TWO_WEEKS = 336;
const MONTHLY = 720;

/**
 * The days after which a copy is out of date. What is read daily or more often has two. A slower one has
 * its schedule and a quarter of it. A longer limit would hide a job that had stopped.
 */
export function outOfDateAfter(readEveryHours) {
  return readEveryHours <= DAILY ? 2 : Math.ceil((readEveryHours / 24) * 1.25);
}

function kind(label, readEveryHours, cityPage, cityUpdates, sourceContractId, limitDays = outOfDateAfter(readEveryHours)) {
  return Object.freeze({ label, read_every_hours: readEveryHours, limit_days: limitDays, city_page: cityPage, city_updates: cityUpdates, source_contract_id: sourceContractId });
}

const CHECKBOOK = "https://www.checkbooknyc.com/";
const COMMUNITY_BOARDS = "https://www.nyc.gov/site/cau/community-boards/community-boards.page";
const COUNCIL_MEMBERS = "https://council.nyc.gov/districts/";
const CITY_RECORD = "https://a856-cityrecord.nyc.gov/";
const PASSPORT_CONTRACTS = "https://a0333-passportpublic.nyc.gov/contracts.html";
const MTA_CONTRACTING = "https://www.mta.info/agency/construction-and-development/contracting";
const ZAP = "https://zap.planning.nyc.gov/projects";

/** Each limit follows from how often the source is read, and is never looser than its own contract. */
export const RECORD_KINDS = Object.freeze({
  notices: kind("City Record notices", DAILY, CITY_RECORD, "Every weekday", "city-record"),
  hearings: kind("City Record hearings", DAILY, CITY_RECORD, "Every weekday", "city-record"),
  community_board_meetings: kind("Community board meetings", DAILY, COMMUNITY_BOARDS, "When a board changes its calendar", "non-council-board-minutes", 1.5),
  council_meetings: kind("City Council meetings", DAILY, "https://legistar.council.nyc.gov/Calendar.aspx", "Daily", "nyc-council-legistar", 1.5),
  standards_appeals_hearings: kind("Board of Standards and Appeals hearings", DAILY, "https://www.nyc.gov/site/bsa/public-hearings/upcoming-hearing-info.page", "Before each monthly hearing", null),
  oath_hearings: kind("OATH administrative hearings", DAILY, "https://www.nyc.gov/site/oath/hearings/calendar.page", "Daily", "oath-trial-calendar"),
  other_meetings: kind("Public Design Commission hearings", DAILY, "https://www.nyc.gov/site/designcommission/review/meeting-schedule/meeting-schedule.page", "Monthly", "pdc-calendar"),
  rules: kind("City rulemaking notices", DAILY, "https://rules.cityofnewyork.us/", "Every weekday", "city-record"),
  exams: kind("City exam schedules", DAILY, "https://www.nyc.gov/site/dcas/employment/exam-schedules-open-competitive-exams.page", "Monthly", null),
  rezonings: kind("Land projects under review", DAILY, ZAP, "Daily", "zap-projects"),
  completed_land_projects: kind("Completed land projects", DAILY, ZAP, "Monthly", "zap-projects"),
  registered_contracts: kind("Contracts registered with the Comptroller", DAILY, CHECKBOOK, "Daily", "checkbook-contracts"),
  vendor_contract_record: kind("A vendor's registered contract record", DAILY, CHECKBOOK, "Daily", "checkbook-contracts"),
  contract_totals: kind("Contracts counted in agency and company totals", DAILY, CHECKBOOK, "Daily", "checkbook-contracts"),
  payments: kind("City payments", TWICE_WEEKLY, CHECKBOOK, "Daily", "checkbook-spending"),
  contract_payments: kind("Payments shown on contract records", DAILY, CHECKBOOK, "Daily", "checkbook-spending"),
  nycha_contracts: kind("Housing Authority contracts", DAILY, CHECKBOOK, "Daily", "checkbook-nycha-contracts"),
  passport_contracts: kind("PASSPort contracts", DAILY, PASSPORT_CONTRACTS, "Daily", "passport-public-contracts"),
  passport_solicitations: kind("PASSPort solicitations", DAILY, "https://a0333-passportpublic.nyc.gov/rfx.html", "Daily", "passport-public-rfx"),
  award_notices: kind("City Record award notices", DAILY, CITY_RECORD, "Every weekday", "ocp-recent-contract-awards"),
  state_contract_notices: kind("State Contract Reporter notices", DAILY, "https://www.nyscr.ny.gov/Ads/Search", "Daily", "nys-contract-reporter"),
  mta_solicitations: kind("MTA solicitations", DAILY, `${MTA_CONTRACTING}/current-opportunities`, "Weekly", "mta-current-opportunities"),
  mta_bids: kind("MTA bid results", DAILY, `${MTA_CONTRACTING}/bid-results`, "Weekly", "mta-bid-results"),
  mta_awards: kind("MTA contract awards", DAILY, `${MTA_CONTRACTING}/recent-awards`, "Weekly", "mta-bid-results"),
  mta_annual_contracts: kind("MTA yearly contract list", WEEKLY, "https://data.ny.gov/d/twsw-2mqa", "Yearly", null),
  bid_openings: kind("Bid openings", DAILY, "https://www.nyc.gov/site/dcas/business/recent-dcas-bid-tabulations.page", "When an agency opens bids", null),
  capital_projects: kind("Capital project budgets", WEEKLY, "https://data.cityofnewyork.us/d/fb86-vt7u", "Three times a year", null),
  oversight_contracts: kind("Oversight findings: contracts and payments", WEEKLY, CHECKBOOK, "Daily", "checkbook-contracts"),
  oversight_contract_lists: kind("Oversight findings: contract and award lists", DAILY, CHECKBOOK, "Daily", "checkbook-contracts"),
  oversight_notices: kind("Oversight findings: City Record notices", DAILY, CITY_RECORD, "Every weekday", "city-record"),
  oversight_bids: kind("Oversight findings: bid results", DAILY, "https://www.nyc.gov/site/dcas/business/recent-dcas-bid-tabulations.page", "When an agency opens bids", null),
  oversight_bid_documents: kind("Oversight findings: PASSPort bid documents", DAILY, "https://a0333-passportpublic.nyc.gov/rfx.html", "Daily", "passport-public-rfx"),
  oversight_registers: kind("Oversight findings: exclusion lists and company registers", WEEKLY, "https://data.ny.gov/d/i4jv-zkey", "Daily to monthly", "nys-dol-contractor-registry"),
  oversight_capital: kind("Oversight findings: capital project reports", WEEKLY, "https://data.cityofnewyork.us/d/fb86-vt7u", "Three times a year", null),
  oversight_property: kind("Oversight findings: City property and deeds", WEEKLY, "https://data.cityofnewyork.us/d/fn4k-qyk2", "Monthly to yearly", null),
  oversight_audits: kind("Oversight findings: audit recommendations", WEEKLY, "https://data.cityofnewyork.us/d/nekg-b6tw", "As each report comes out", null),
  oversight_mwbe_reports: kind("Oversight findings: M/WBE plans and reports", WEEKLY, "https://www.nyc.gov/site/sbs/businesses/mwbe-reports.page", "Quarterly to yearly", null),
  oversight_plans: kind("Oversight findings: agency procurement plans", DAILY, "https://www.nyc.gov/site/mocs/resources/standard-prof-services-ll63.page", "Yearly", null),
  oversight_lobbying: kind("Oversight findings: lobbying and payroll", WEEKLY, "https://data.cityofnewyork.us/d/fmf3-knd8", "Monthly to yearly", "city-clerk-elobbyist"),
  oversight_nonprofits: kind("Oversight findings: nonprofit funding", WEEKLY, "https://rnd.council.nyc.gov/expense_funding/", "Several times a year", "council-expense-funding"),
  organizations: kind("People and organizations", DAILY, "https://www.nyc.gov/nyc-resources/agencies.page", "As each City source is updated", null),
  council_members: kind("City Council members", DAILY, COUNCIL_MEMBERS, "When membership changes", "nyc-council-members"),
  council_committees: kind("City Council committees", DAILY, "https://council.nyc.gov/committees/", "When membership changes", "city-council-committee-membership"),
  agencies: kind("City agencies", MONTHLY, "https://www.nyc.gov/nyc-resources/agencies.page", "When an agency changes", "nyc-agencies"),
  vendors: kind("Vendors in award notices", DAILY, CITY_RECORD, "Every weekday", "ocp-recent-contract-awards"),
  // The full refresh reads the records behind these links twice a day, and an hourly job copies them to
  // the database the company and agency pages ask. The file moves with the nightly data change.
  record_links: kind("City records linked to each company and agency", HOURLY, CITY_RECORD, "Every weekday", null, 1),
  record_link_file: kind("City records linked to each company and agency: the file behind record link pages", DAILY, CITY_RECORD, "Every weekday", null),
  community_boards: kind("Community boards", MONTHLY, COMMUNITY_BOARDS, "When a board changes", "non-council-board-minutes"),
  community_board_members: kind("Community board members and committees", WEEKLY, COMMUNITY_BOARDS, "When a board changes", null),
  appointments: kind("City job appointments", DAILY, CITY_RECORD, "Every weekday", "city-record"),
  council_votes: kind("City Council roll-call votes", DAILY, "https://legistar.council.nyc.gov/Legislation.aspx", "After each Council vote", null),
  council_matters: kind("City Council matter pages", DAILY, "https://legistar.council.nyc.gov/Legislation.aspx", "After each Council meeting", null),
  board_budget_requests: kind("Community board budget requests", MONTHLY, "https://www.nyc.gov/site/omb/publications/community-board-budget-register.page", "Yearly", "omb-community-board-budget-requests"),
  city_property_actions: kind("City property sales and leases", DAILY, "https://www.nyc.gov/site/dcas/business/real-estate-services.page", "Monthly", null),
  ny_nonprofits: kind("NY tax-exempt nonprofits (IRS)", WEEKLY, "https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf", "Monthly", "irs-eo-bmf-ny"),
  mwbe_certified_businesses: kind("NYC certified M/WBE businesses", EVERY_TWO_WEEKS, "https://sbsconnect.nyc.gov/", "Weekly", "sbs-certified-business-list"),
  doing_business_registry: kind("NYC Doing Business database", WEEKLY, "https://www.nyc.gov/site/mocs/doing-business/doing-business-database.page", "Monthly", "doing-business-entities"),
  sca_prequalified_firms: kind("School Construction prequalified firms", WEEKLY, "https://www.nycsca.org/Business/Working-With-the-SCA/Prequalification", "Monthly", "nyc-sca-prequalified-firms"),
  state_contractors: kind("State contractor registry", WEEKLY, "https://data.ny.gov/d/i4jv-zkey", "Daily", "nys-dol-contractor-registry"),
  state_entities: kind("State corporate records", WEEKLY, "https://data.ny.gov/d/n9v6-gdp6", "Daily", "dos-active-entities"),
  certificates_of_occupancy: kind("Certificates of occupancy", DAILY, "https://data.cityofnewyork.us/d/bs8b-p36w", "Daily", "dob-certificate-of-occupancy"),
  tax_lien_sales: kind("Tax lien sale lists", DAILY, "https://data.cityofnewyork.us/d/9rz4-mjek", "Before each lien sale", "dof-tax-lien-sale-lists"),
  environmental_designations: kind("Environmental requirements on land project lots", DAILY, "https://data.cityofnewyork.us/d/hxm3-23vy", "Several times a year", null),
  later_housing: kind("Housing built after a land decision", DAILY, "https://data.cityofnewyork.us/d/br6q-ssj3", "Twice a year", null),
  neighborhoods: kind("Neighborhood names", DAILY, "https://data.cityofnewyork.us/d/9nt8-h7nd", "When City Planning changes one", null),
  inclusionary_housing: kind("Mandatory Inclusionary Housing areas", DAILY, "https://data.cityofnewyork.us/d/m79g-k9r4", "When the Council adopts one", "mandatory-inclusionary-housing"),
  exam_certifications: kind("Civil service list certifications", DAILY, "https://data.cityofnewyork.us/d/a9md-ynri", "Daily", "civil-service-list-certification"),
  lobbying_reports: kind("Lobbying reports", DAILY, "https://data.cityofnewyork.us/d/fmf3-knd8", "Monthly", "city-clerk-elobbyist"),
  council_funding: kind("Council expense funding", DAILY, "https://rnd.council.nyc.gov/expense_funding/", "Several times a year", "council-expense-funding"),
  council_committee_memberships: kind("Council committee membership history", DAILY, "https://data.cityofnewyork.us/d/aabe-yfm9", "Several times a year", "city-council-committee-membership"),
  borough_president_recommendations: kind("Borough President land use recommendations", DAILY, "https://data.cityofnewyork.us/d/4j6i-9rmr", "Not since 2021", "ulurp-recommendations"),
  payroll_titles: kind("City payroll by job title", DAILY, "https://data.cityofnewyork.us/d/k397-673e", "Yearly", "citywide-payroll"),
  agency_finances: kind("Agency spending and staffing history", DAILY, "https://www.ibo.nyc.gov/content/data-center", "Yearly", "ibo-fiscal-history"),
  procurement_plans: kind("Agency contracting plans", DAILY, "https://www.nyc.gov/site/mocs/resources/standard-prof-services-ll63.page", "Yearly", null),
  construction_notice_projects: kind("Capital projects named in construction notices", DAILY, "https://data.cityofnewyork.us/d/fb86-vt7u", "Three times a year", null),
  open_contract_addresses: kind("Where to send a bid on an open contract", DAILY, CITY_RECORD, "Every weekday", "city-record"),
  board_minutes_check: kind("Which community boards posted minutes", EVERY_FIVE_DAYS, COMMUNITY_BOARDS, "When a board posts minutes", "non-council-board-minutes"),
  registration_wait_estimate: kind("Past awards behind our registration estimates", EVERY_FIVE_DAYS, CITY_RECORD, "Every weekday", "city-record"),
  rule_timing_estimate: kind("Past rules behind our adoption estimates", EVERY_FIVE_DAYS, CITY_RECORD, "Every weekday", "city-record"),
  property_sale_estimate: kind("Past property sales behind our timing estimates", EVERY_FIVE_DAYS, CITY_RECORD, "Every weekday", "city-record"),
  land_review_estimate: kind("Past land reviews behind our timing estimates", EVERY_FIVE_DAYS, ZAP, "Daily", "zap-projects"),
  legal_code: kind("Administrative Code", DAILY, "https://codelibrary.amlegal.com/codes/newyorkcity/latest/overview", "Several times a year", "nyc-administrative-code"),
  parcels: kind("Tax lots", DAILY, "https://zola.planning.nyc.gov/", "Several times a year", "mappluto"),
  consultations: kind("City consultations", DAILY, "https://www.nyc.gov/", "When an agency opens one", "public-consultations"),
  // The registers the oversight findings stand on. Each is checked every day, or read whole once a week
  // where its publisher gives no date. The check is what these limits are about.
  register_federal_exclusions: kind("Findings register: Federal exclusion list", DAILY, "https://sam.gov/data-services/Exclusions/Public%20V2", "Daily", null),
  register_medicaid_exclusions: kind("Findings register: State Medicaid exclusions", DAILY, "https://omig.ny.gov/medicaid-fraud/medicaid-exclusions", "Daily", null),
  register_state_debarred: kind("Findings register: State debarred contractors", DAILY, "https://apps.labor.ny.gov/EDList/searchPage.do", "When a contractor is listed", null),
  register_state_contractor_registry: kind("Findings register: State contractor registry", DAILY, "https://data.ny.gov/d/i4jv-zkey", "Daily", null),
  register_state_non_responsible: kind("Findings register: State non-responsible entities", DAILY, "https://data.ny.gov/d/jhxt-dfv6", "When an entity is listed", null),
  register_doing_business: kind("Findings register: Doing Business database", DAILY, "https://data.cityofnewyork.us/d/72mk-a8z7", "Monthly", null),
  register_city_property: kind("Findings register: City owned and leased property", DAILY, "https://data.cityofnewyork.us/d/fn4k-qyk2", "Yearly", null),
  register_council_funding: kind("Findings register: Council discretionary funding", DAILY, "https://data.cityofnewyork.us/d/4d7f-74pe", "Not since 2021", null),
  register_campaign_contributions: kind("Findings register: campaign contributions", DAILY, "https://www.nyccfb.info/follow-the-money/data-library/", "After each filing deadline", null),
  register_irs_nonprofits: kind("Findings register: IRS list of nonprofits", DAILY, "https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf", "Monthly", null),
  register_irs_return_index: kind("Findings register: IRS index of nonprofit returns", DAILY, "https://www.irs.gov/charities-non-profits/form-990-series-downloads", "Monthly", null),
  register_lobbying: kind("Findings register: lobbying reports", DAILY, "https://data.cityofnewyork.us/d/fmf3-knd8", "Monthly", null),
  register_tax_lots: kind("Findings register: tax lots", DAILY, "https://data.cityofnewyork.us/d/64uk-42ks", "Several times a year", null),
  register_payroll: kind("Findings register: City payroll", DAILY, "https://data.cityofnewyork.us/d/k397-673e", "Yearly", null),
  register_state_corporations: kind("Findings register: State corporations", DAILY, "https://data.ny.gov/d/n9v6-gdp6", "Daily", null),
  register_bid_documents: kind("Findings register: bid documents", DAILY, "https://passport.cityofnewyork.us/page.aspx/en/rfp/request_browse_public", "When an agency posts one", null),
  register_goal_reports: kind("Findings register: M/WBE plans and reports", WEEKLY, "https://www.nyc.gov/site/sbs/businesses/mwbe-reports.page", "Four times a year", null),
  register_procurement_plans: kind("Findings register: agency procurement plans", DAILY, "https://www.nyc.gov/site/mocs/resources/standard-prof-services-ll63.page", "Yearly", null),
  register_deeds: kind("Findings register: deeds and leases of City lots", WEEKLY, "https://data.cityofnewyork.us/d/8h5j-fqxa", "Monthly", null),
  register_nonprofit_returns: kind("Findings register: nonprofit tax returns (Form 990)", WEEKLY, "https://www.irs.gov/charities-non-profits/form-990-series-downloads", "Monthly", null),
  campaign_committees: kind("Campaign finance filings (CFB)", WEEKLY, "https://www.nyccfb.info/follow-the-money/", "Several times a year", "cfb-campaign-contributions"),
});

const CONTRACT_SOURCES = Object.freeze({
  checkbook_contracts: "registered_contracts",
  checkbook_spending: "contract_payments",
  checkbook_nycha_contracts: "nycha_contracts",
  passport_public_contracts: "passport_contracts",
  passport_public_rfx: "passport_solicitations",
  city_record: "award_notices",
  nys_contract_reporter: "state_contract_notices",
  mta_current_opportunities: "mta_solicitations",
  mta_bid_results: "mta_bids",
  mta_cd_awards: "mta_awards",
  mta_annual_contracts: "mta_annual_contracts",
});

const MEETING_SOURCES = Object.freeze({
  city_record: "hearings",
  community_board: "community_board_meetings",
  nyc_legistar_events: "council_meetings",
  bsa_calendar: "standards_appeals_hearings",
});

const ORGANIZATION_INPUTS = Object.freeze({
  "council-members": "council_members",
  "council-committees": "council_committees",
  agencies: "agencies",
  vendors: "vendors",
  "community-board-places": "community_boards",
  "community-board-people": "community_board_members",
  "community-board-committees": "community_board_members",
  appointments: "appointments",
});

/** The kinds the organizations answer dates. The one named "organizations" is given only when no input says when it was read. */
export const ORGANIZATION_KINDS = Object.freeze([...new Set(Object.values(ORGANIZATION_INPUTS))]);

/** The sources behind the oversight findings, as the published figures name them, by the kind that dates them. */
export const OVERSIGHT_SOURCES = Object.freeze({
  "Checkbook NYC contracts": "oversight_contracts",
  "Checkbook NYC payments": "oversight_contracts",
  "Checkbook NYC contract history": "oversight_contracts",
  "Contracts and awards on CityScroll": "oversight_contract_lists",
  "Registered contracts on CityScroll": "oversight_contract_lists",
  "City Record notices": "oversight_notices",
  "City Record award notices": "oversight_notices",
  "Bid results from DOT, DEP and DCAS": "oversight_bids",
  "DCAS list of bid tabulations": "oversight_bids",
  "Bid documents in PASSPort": "oversight_bid_documents",
  "Federal and State exclusion lists": "oversight_registers",
  "State, IRS, federal and campaign finance registers": "oversight_registers",
  "Doing Business database": "oversight_registers",
  "Capital project reports": "oversight_capital",
  "City owned and leased property": "oversight_property",
  "Recorded deeds and leases": "oversight_property",
  "Tax lots": "oversight_property",
  "Agency procurement plans": "oversight_plans",
  "Comptroller audit recommendations": "oversight_audits",
  "M/WBE plans and reports": "oversight_mwbe_reports",
  "Lobbying reports": "oversight_lobbying",
  "City payroll": "oversight_lobbying",
  "IRS nonprofit records": "oversight_nonprofits",
  "Nonprofit tax returns (Form 990)": "oversight_nonprofits",
  "Council discretionary funding": "oversight_nonprofits",
});

/** The bid ledger names each agency's own bid files, so its sources are known by their ending. */
export const oversightKind = (source) => OVERSIGHT_SOURCES[source] ?? (source.endsWith(" bid results") ? "oversight_bids" : null);

/** Each finding's sources were read on their own days. A source known by its edition alone has no day to give. */
const oversightDates = (indicators, options) => oldestPerKind((indicators || []).flatMap(({ records_read: read }) => Object.entries(read))
  .filter(([source, on]) => instant(on) && oversightKind(source))
  .map(([source, on]) => recordDate(oversightKind(source), on, options)));

/**
 * The sources behind the leads, as the lead file names them. A lead is counted from the same
 * readings as the oversight findings, so its sources are dated by the same kinds.
 */
export const LEAD_SOURCES = Object.freeze({
  "City Record Online": "oversight_notices",
  "Checkbook NYC, registered contracts": "oversight_contracts",
  "Checkbook NYC, spending": "oversight_contracts",
  "Contract awards in Checkbook NYC and PASSPort": "oversight_contracts",
  "Bid opening results of DOT, DEP and DCAS": "oversight_bids",
  "Recent citywide bid tabulations": "oversight_bids",
  "Solicitation documents in PASSPort": "oversight_bid_documents",
  "Doing Business Database": "oversight_registers",
  "Federal and New York State exclusion and debarment lists": "oversight_registers",
  "Capital Projects Dashboard": "oversight_capital",
  "City Owned and Leased Property": "oversight_property",
  "ACRIS recorded documents": "oversight_property",
  "ACRIS recorded documents, lots": "oversight_property",
  "ACRIS recorded documents, parties": "oversight_property",
  "Audit recommendations tracker": "oversight_audits",
  "Lobbying reports": "oversight_lobbying",
  "Citywide Payroll Data": "oversight_lobbying",
  "Nonprofit annual returns filed electronically": "oversight_nonprofits",
});

/** A case names the kind of record on each side, not the source by its name. */
const LEAD_CASE_RECORD_KINDS = Object.freeze({
  Notices: "oversight_notices",
  Contracts: "oversight_contracts",
  Payments: "oversight_contracts",
  Land: "oversight_property",
  "Nonprofit filings": "oversight_nonprofits",
  Lobbying: "oversight_lobbying",
  People: "oversight_lobbying",
});

const LINKED_RECORD_SOURCES = Object.freeze({
  city_record: "notices",
  checkbook: "registered_contracts",
  checkbook_contracts: "registered_contracts",
  passport: "passport_contracts",
  passport_public_contracts: "passport_contracts",
});

const SEARCH_LENSES = Object.freeze({
  notices: "notices",
  people: "council_members",
  agencies: "agencies",
  vendors: "vendors",
  committees: "council_committees",
  community_boards: "community_boards",
  exams: "exams",
  consultations: "consultations",
  parcels: "parcels",
  land: "rezonings",
  meetings: "community_board_meetings",
  rules: "rules",
  legal_code: "legal_code",
});

const instant = (value) => {
  const at = typeof value === "string" ? value.trim() : "";
  return /^\d{4}-\d{2}-\d{2}/.test(at) && Number.isFinite(Date.parse(at)) ? at : null;
};

/** The only kinds that may stay current past their limit, each with its reason. */
export const FINISHED_RECORDS = Object.freeze({
  payments: "A fiscal year that has closed is read once, because its payments no longer change.",
});

/** When a read happened, at the latest. A day without an hour lasts until midnight in New York. */
const readBy = (at) => Date.parse(at) + (at.length === 10 ? DAY_MS + 5 * 3_600_000 : 0);

/**
 * One kind of record, the day it was last read, and whether that is recent enough. A source can say that
 * it is behind before its limit. Only finished records can be current after it.
 */
export function recordDate(id, readAt, { nowMs = Date.now(), behind = false, finished = false } = {}) {
  const definition = RECORD_KINDS[id];
  if (!definition) throw new TypeError(`unknown kind of record: ${id}`);
  if (finished && !FINISHED_RECORDS[id]) throw new TypeError(`${id} has no finished records`);
  // Some sources record the day of a read and not the hour, stored as midnight UTC.
  // It stays a day, because midnight UTC is the evening before in New York.
  const at = instant(readAt)?.replace(/T00:00:00(?:\.0+)?Z$/, "") ?? null;
  const old = behind || (at && !finished && nowMs - readBy(at) > definition.limit_days * DAY_MS);
  return { kind: id, label: definition.label, last_read_at: at, state: !at ? "unknown" : old ? "behind" : "current", city_page: definition.city_page };
}

/** A large file is read at most once a week, so a newer one at its publisher is not late until then. */
const WEEKLY_READ_DAYS = outOfDateAfter(WEEKLY);

/**
 * A register is dated twice: by our last check, and by its publisher's last change. A publisher that has
 * changed nothing since 2021 leaves our copy current. A missed check does not, and neither does a newer
 * file at the publisher that we have not read.
 */
export function registerDate(id, entry, options = {}) {
  const { nowMs = Date.now() } = options;
  const [changed, read] = [instant(entry?.publisher_changed_at), instant(entry?.read_at)];
  const newer = Boolean(changed && read && Date.parse(changed) > Date.parse(read));
  const date = recordDate(id, entry?.checked_at, options);
  return {
    ...date,
    state: date.state === "current" && newer && nowMs - Date.parse(read) > WEEKLY_READ_DAYS * DAY_MS ? "behind" : date.state,
    register: { publisher_changed_at: changed, copy_read_at: read, newer_at_publisher: newer, refused_on: instant(entry?.problem?.on), blocked: entry?.problem?.blocked === true },
  };
}

/**
 * A table that is asked every day whether it changed, and read again when it did. The copy keeps the day
 * it was read, which can be a year ago for a table the City leaves alone, so the date that counts is the
 * day it was last asked. A newer table we have not read within the row's limit puts it out of date.
 */
export function checkedDate(id, readAt, check, options = {}) {
  const [asked, read] = [instant(check?.checked_at), instant(readAt)];
  if (!asked || !read) return recordDate(id, readAt, options);
  const checked = Date.parse(asked) > Date.parse(read) ? asked : read;
  const { nowMs = Date.now() } = options;
  const date = registerDate(id, { ...check, checked_at: checked, read_at: read }, options);
  const { publisher_changed_at: changed, newer_at_publisher: newer } = date.register;
  const missed = newer && nowMs - Date.parse(changed) > RECORD_KINDS[id].limit_days * DAY_MS;
  return { ...date, state: missed ? "behind" : date.state, register: { ...date.register, read_when_changed: true } };
}

/**
 * A row built from several sources is only as new as the one checked longest ago, and each source is held
 * to its own schedule. A source with no date of its own leaves the row unchecked, because nothing then
 * says that its part of the row is recent. `inputs` are `{ name, read_every_hours, read_at, check }`.
 */
export function inputsDate(id, inputs, { nowMs = Date.now() } = {}) {
  const held = inputs.map(({ name, read_every_hours: hours, read_at: readAt, check }) => {
    const [read, asked, changed] = [instant(readAt), instant(check?.checked_at), instant(check?.publisher_changed_at)];
    const at = read && asked && Date.parse(asked) > Date.parse(read) ? asked : read;
    const limit = outOfDateAfter(hours) * DAY_MS;
    // A newer table at the publisher that we have not read counts from the day the City changed it.
    const unread = at && changed && Date.parse(changed) > readBy(read) && nowMs - Date.parse(changed) > limit;
    return { name, last_read_at: at, state: !at ? "unknown" : unread || nowMs - readBy(at) > limit ? "behind" : "current" };
  });
  let oldest = null;
  let state = "current";
  for (const input of held) {
    if (input.last_read_at && !(oldest && Date.parse(oldest) <= Date.parse(input.last_read_at))) oldest = input.last_read_at;
    if (input.state === "behind" || state === "current") state = input.state;
  }
  // A day beside "could not check" reads as the day we read it. Until every source has one, the row has none.
  return { ...recordDate(id, state === "unknown" ? null : oldest, { nowMs }), state, inputs: held };
}

/** The checks behind the rows a search can date, by the name the check file gives each source. */
const SEARCH_CHECKS = Object.freeze({ legal_code: "legal-code" });

/** The other sources behind two kinds of result, which the search index's own date does not cover. */
const SEARCH_INPUTS = Object.freeze({
  exams: Object.freeze({ "Exam schedule history": "exam-schedule-history", "Exam notice details": "exam-notice-details", "Exam notice fees": "exam-notice-fees" }),
  parcels: Object.freeze({ "Lots suited to gardens": "city-garden-lots" }),
});

/** Several readings of one kind count as the oldest of them. */
export function oldestPerKind(dates) {
  const byKind = new Map();
  for (const date of dates) {
    const held = byKind.get(date.kind);
    if (!held || !date.last_read_at || (held.last_read_at && Date.parse(date.last_read_at) < Date.parse(held.last_read_at))) byKind.set(date.kind, date);
  }
  return [...byKind.values()];
}

const fromSources = (sources, kinds, options, use = () => true) => Object.entries(sources || {})
  .filter(([source, entry]) => kinds[source] && use(entry, source))
  .map(([source, entry]) => recordDate(kinds[source], entry?.generated_at, options));

function contractDates(contracts, options) {
  const observed = new Map();
  for (const contract of contracts) {
    for (const [source, entry] of Object.entries(contract?.coverage?.source_envelopes || {})) {
      if (entry?.state === "observed") observed.set(source, entry);
    }
  }
  return fromSources(Object.fromEntries(observed), CONTRACT_SOURCES, options);
}

function linkedRecordDates(records, options, noticesReadAt) {
  const newest = new Map();
  for (const { source, observed_at: at } of records) {
    const id = LINKED_RECORD_SOURCES[source?.system];
    if (id && instant(at) && (!newest.has(id) || Date.parse(at) > Date.parse(newest.get(id)))) newest.set(id, at);
  }
  return [...newest].map(([id, at]) => recordDate(id, id === "notices" ? noticesReadAt || at : at, options));
}

/** The dates of the organizations model: every input it is made from, by kind. */
function organizationDates(freshness, options) {
  if (!freshness) return [];
  const inputs = (freshness.input_dates || []).filter((input) => ORGANIZATION_INPUTS[input.id]);
  if (!inputs.length) return [recordDate("organizations", freshness.as_of, options)];
  return oldestPerKind(inputs.map((input) => recordDate(ORGANIZATION_INPUTS[input.id], input.read_at, options)));
}

/** Payments are dated by the newest year read. A finished year does not change, so it does not go out of date. */
function paymentDate(years, options) {
  const readAt = years.map((year) => year.read_at).filter(instant).sort().at(-1);
  return recordDate("payments", readAt, { ...options, finished: years.every((year) => year.complete) });
}

/** Each lead says which sources its count was read from, and on which day. A source with no kind here gives no date. */
const leadDates = (leads, options) => oldestPerKind((leads || []).flatMap((lead) => lead?.what_was_read || [])
  .filter(({ source, read_on: on }) => instant(on) && LEAD_SOURCES[source])
  .map(({ source, read_on: on }) => recordDate(LEAD_SOURCES[source], on, options)));

/** One case is dated by each of its sides. A page of cases is dated by the day its file was read. */
function leadCaseDates(result, options) {
  const sides = result.case
    ? result.case.sides.map((side) => [side.record_kind, side.read_on])
    : result.cases ? [[result.lead?.record_kinds?.[0], result.read_on]] : [];
  return oldestPerKind(sides.filter(([kind, on]) => LEAD_CASE_RECORD_KINDS[kind] && instant(on))
    .map(([kind, on]) => recordDate(LEAD_CASE_RECORD_KINDS[kind], on, options)));
}

function landProjectDates(freshness, options) {
  if (!freshness) return [];
  const id = freshness.population === "warehouse_floor" ? "completed_land_projects" : "rezonings";
  return [recordDate(id, freshness.as_of, { ...options, behind: freshness.stale === true })];
}

const DATED_ANSWERS = Object.freeze({
  search_notices: (_result, options, { noticesReadAt }) => [recordDate("notices", noticesReadAt, options)],
  get_notice: (result, options, { noticesReadAt }) => (result.availability !== "available" ? [] : [
    recordDate("notices", result.source === "materialized" ? result.generated_at || noticesReadAt : new Date(options.nowMs).toISOString(), options),
  ]),
  get_entity_dossier: (result, options, { noticesReadAt }) => [
    ...linkedRecordDates(result.dossier?.linked_records || [], options, noticesReadAt),
    ...(result.dossier?.payments ? [paymentDate(result.dossier.payments.by_year, options)] : []),
  ],
  get_entity_relationships: (result, options, { noticesReadAt }) => linkedRecordDates(
    (result.graph?.nodes || []).map((node) => node.provenance || {}), options, noticesReadAt,
  ),
  get_contract: (result, options) => contractDates([result.contract], options),
  browse_contracts: (result, options) => (result.coverage?.population === "registered"
    ? [recordDate("contract_totals", result.freshness?.as_of, options)]
    : result.results?.length
      ? contractDates(result.results, options)
      : fromSources(result.coverage?.sources, CONTRACT_SOURCES, options, (entry, source) => entry?.row_count >= 1 && source !== "mta_annual_contracts")),
  // Contracts hold one row of the State's yearly MTA list. The list itself is dated by its own lookup.
  get_mta_contracts: (result, options) => [recordDate("mta_annual_contracts", result.freshness?.as_of, options)],
  // Each agency's bid files are read on their own, so the oldest reading dates them all.
  browse_bid_openings: (result, options) => {
    const sources = result.coverage?.sources || [];
    return sources.length ? oldestPerKind(sources.map((source) => recordDate("bid_openings", source.read_on, options))) : [];
  },
  // The list is one daily read of PASSPort's contracts file.
  browse_contracts_ending: (result, options) => [recordDate("passport_contracts", result.freshness?.read_on, options)],
  get_capital_project: (result, options) => [recordDate("capital_projects", result.freshness?.as_of, options)],
  analyze_contracts: (result, options) => [recordDate("contract_totals", result.population?.source_population?.observed_at || result.freshness?.as_of, options)],
  get_vendor_payments: (result, options) => (result.coverage?.fiscal_years?.length ? [paymentDate(result.coverage.fiscal_years, options)] : []),
  get_vendor_contract_record: (result, options) => (result.freshness?.as_of ? [recordDate("vendor_contract_record", result.freshness.as_of, options)] : []),
  get_procurement_oversight: (result, options) => oversightDates(result.indicators, options),
  list_leads: (result, options) => leadDates(result.leads, options),
  get_lead: (result, options) => leadDates(result.lead ? [result.lead] : [], options),
  get_case: (result, options) => leadCaseDates(result, options),
  get_person_or_organization: (result, options) => organizationDates(result.freshness, options),
  browse_organizations: (result, options) => organizationDates(result.freshness, options),
  get_meeting: (result, options) => {
    const source = result.coverage?.source_system || result.source?.source_system;
    if (!source) return [];
    // Each board's calendar is read on its own, so a board's meeting has its own date.
    const own = source === "community_board" ? result.meeting?.source_observation?.observed_at : null;
    const entry = result.coverage?.sources?.[source];
    return [recordDate(MEETING_SOURCES[source] || "other_meetings", own || entry?.generated_at || result.freshness?.as_of, options)];
  },
  browse_meetings: (result, options) => {
    const board = result.applied_filters?.community_board
      && (result.results || []).filter((row) => row.source_system === "community_board")
        .map((row) => row.source_receipt?.observed_at).filter(instant).sort().at(-1);
    // Each board's calendar is read on its own, so the one read longest ago dates them all.
    const reads = result.coverage?.sources?.community_board?.reads;
    const readAt = board || (reads && communityBoardsReadOn(reads, options.nowMs));
    return fromSources(result.coverage?.sources, MEETING_SOURCES, options)
      .map((date) => (date.kind === "community_board_meetings" && (board || reads) ? recordDate(date.kind, readAt, options) : date));
  },
  browse_rules: (result, options) => [recordDate("rules", result.freshness?.observed_at || result.freshness?.as_of, options)],
  // Exam pages are built from about ten files. The oldest of them dates the row, not the schedule alone.
  browse_exams: (result, options) => [recordDate("exams", result.source_check?.oldest_file_read_on, { ...options, behind: result.source_check?.stale === true })],
  get_land_project: (result, options) => landProjectDates(result.project?.freshness, options),
  get_land_decision_path: (result, options) => landProjectDates(result.freshness, options),
  browse_land_projects: (result, options) => {
    const sources = result.coverage?.sources;
    return [
      ...(sources?.active_lookup ? [recordDate("rezonings", sources.active_lookup.materialized_at, options)] : []),
      ...(sources?.warehouse_floor ? [recordDate("completed_land_projects", sources.warehouse_floor.materialized_at, options)] : []),
    ];
  },
  search_federated: (result, options, { noticesReadAt, examsReadOn, sourceChecks }) => {
    // These two give the day of the City's own list, or none. The day we read it is known apart.
    const readAt = { notices: noticesReadAt, exams: examsReadOn };
    const searched = Object.values(result.coverage?.by_lens || {}).filter((lens) => SEARCH_LENSES[lens.lens]);
    const matched = searched.filter((lens) => lens.matched_count > 0);
    // Finding nothing in an old copy says little, so an empty search dates everything it looked in.
    return oldestPerKind((matched.length ? matched : searched.filter((lens) => lens.state === "empty"))
      .map((lens) => {
        const id = SEARCH_LENSES[lens.lens];
        const others = SEARCH_INPUTS[lens.lens];
        if (others) {
          const { inputs: _inputs, ...date } = inputsDate(id, [
            { name: lens.lens, read_every_hours: DAILY, read_at: readAt[lens.lens] || lens.as_of },
            ...Object.entries(others).map(([name, source]) => ({ name, read_every_hours: DAILY, read_at: sourceChecks?.[source]?.checked_at })),
          ], options);
          return date;
        }
        const { register: _register, ...date } = checkedDate(id, readAt[lens.lens] || lens.as_of,
          sourceChecks?.[SEARCH_CHECKS[lens.lens]], options);
        return date;
      }));
  },
});

export const DATED_TOOLS = Object.freeze(Object.keys(DATED_ANSWERS));

export function recordDatesForAnswer(tool, result, context = {}) {
  const answer = DATED_ANSWERS[tool];
  if (!answer || !result || result.availability === "unavailable") return [];
  return answer(result, { nowMs: context.nowMs ?? Date.now() }, context);
}

/** What the reader is told before the answer, when part of it comes from an old copy. */
export function oldCopyNotice(dates) {
  return dates.filter((date) => date.state === "behind").map((date) => (
    `Out of date: ${date.label}. We last read these on ${readingDay(date.last_read_at)}. Check the City's page: ${date.city_page}`
  )).join("\n");
}

/** The closing line that dates the kinds that are current. */
export function recordDatesLine(dates) {
  const known = dates.filter((date) => date.state === "current");
  return known.length ? `Last read from the City: ${known.map((date) => `${date.label} ${readingDay(date.last_read_at)}`).join("; ")}.` : "";
}

/** A finished tool answer with its dates: in the structured result, and in the text. */
export function withRecordDates(answer, dates) {
  if (!dates.length || answer?.isError || !answer?.structuredContent) return answer;
  const [first, ...rest] = answer.content || [];
  const text = [oldCopyNotice(dates), first?.text, recordDatesLine(dates)].filter(Boolean).join("\n\n");
  return { ...answer, content: [{ type: "text", text }, ...rest], structuredContent: { ...answer.structuredContent, record_dates: dates } };
}

export const RECORD_DATES_OUTPUT_SCHEMA = Object.freeze({
  type: "array",
  description: "When each kind of record behind this answer was last read from the City. state is behind when the copy is older than CityScroll allows; check city_page then.",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "label", "last_read_at", "state", "city_page"],
    properties: {
      kind: { type: "string" },
      label: { type: "string" },
      last_read_at: { type: ["string", "null"] },
      state: { type: "string", enum: ["current", "behind", "unknown"] },
      city_page: { type: "string" },
    },
  },
});
