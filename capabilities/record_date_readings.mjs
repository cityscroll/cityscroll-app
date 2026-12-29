// The questions the data health page asks of the connector's own tools, so the
// page and the tools read the same dates. Each names the kinds of record it is
// expected to date, which the page still lists when that question cannot be asked.

const reading = (id, tool, args, kinds) => Object.freeze({ id, tool, arguments: Object.freeze(args), kinds: Object.freeze(kinds) });

// A question that matches nothing dates the whole collection, not one row of it.
const MATCHES_NOTHING = "zzqx zzqx";

export const RECORD_DATE_READINGS = Object.freeze([
  reading("notices", "search_notices", { limit: 1 }, ["notices"]),
  reading("meetings", "browse_meetings", { limit: 1 }, ["community_board_meetings", "council_meetings", "hearings", "standards_appeals_hearings"]),
  reading("rules", "browse_rules", { limit: 1 }, ["rules"]),
  reading("exams", "browse_exams", { limit: 1 }, ["exams"]),
  reading("land", "browse_land_projects", { limit: 1 }, ["rezonings", "completed_land_projects"]),
  reading("contracts", "browse_contracts", { query: MATCHES_NOTHING, limit: 1 }, ["registered_contracts", "passport_contracts", "award_notices"]),
  reading("contract-totals", "analyze_contracts", { group_by: "agency", measure: "count", limit: 1 }, ["contract_totals"]),
  reading("payments", "get_vendor_payments", { company: "construction" }, ["payments"]),
  reading("bids", "browse_bid_openings", { agency: "DOT", limit: 1 }, ["bid_openings"]),
  reading("capital-projects", "get_capital_project", { project: "RED-366" }, ["capital_projects"]),
  reading("oversight", "get_procurement_oversight", {}, ["procurement_indicators"]),
  reading("organizations", "browse_organizations", { kind: "agency", limit: 1 }, ["organizations"]),
  reading("passages", "retrieve_cited_passages", { query: "public hearing", limit: 1 }, ["passages"]),
  reading("search", "search_federated", { query: MATCHES_NOTHING, limit: 1, scope: ["consultations", "parcels"] }, ["consultations", "parcels"]),
]);
