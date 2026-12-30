import { RESEARCH_IDENTIFIER_SAMPLE_DEFAULT, RESEARCH_IDENTIFIER_SAMPLE_MAXIMUM } from "./research_response_limits.mjs";
// Runtime-safe MCP declarations shared by the Worker adapter and build-time catalog.
// Keep this module free of request handling and optional Worker-only dependencies so
// topology tests can inspect the public tool contract in the site Unit family.

import { DATED_TOOLS, RECORD_DATES_OUTPUT_SCHEMA } from "./record_dates.mjs";
import {
  FEDERATED_SEARCH_CAPABILITY_REFERENCE,
  FEDERATED_SEARCH_LENS_IDS,
  FEDERATED_SEARCH_LIMITS,
  FEDERATED_SEARCH_OUTPUT_SCHEMA,
  FEDERATED_SEARCH_PROVIDER_ID,
  FEDERATED_SEARCH_SCOPE_SCHEMA,
} from "./federated_search.mjs";
import {
  NOTICE_SEARCH_CAPABILITY_REFERENCE,
  NOTICE_SEARCH_COUNT_GROUPS,
  NOTICE_SEARCH_INPUT_BOUNDS,
  NOTICE_SEARCH_LIMITS,
  NOTICE_SEARCH_PROVIDER_ID,
  NOTICE_SEARCH_TYPES,
} from "./notice_search.mjs";
import {
  NOTICE_GET_CAPABILITY_REFERENCE,
  NOTICE_GET_LIMITS,
  NOTICE_GET_PROVIDER_ID,
  NOTICE_GET_REPRESENTATIONS,
  NOTICE_GET_CITATION_OUTPUT_SCHEMA,
} from "./notice_get.mjs";
import {
  ENTITY_DOSSIER_CAPABILITY_REFERENCE,
  ENTITY_DOSSIER_LIMITS,
  ENTITY_DOSSIER_PROVIDER_ID,
} from "./entity_dossier.mjs";
import {
  ENTITY_RELATIONSHIPS_CAPABILITY_REFERENCE,
  ENTITY_RELATIONSHIPS_EDGE_TYPES,
  ENTITY_RELATIONSHIPS_LIMITS,
  ENTITY_RELATIONSHIPS_NODE_TYPES,
  ENTITY_RELATIONSHIPS_PROVIDER_ID,
} from "./entity_relationships.mjs";
import {
  CONTRACT_GET_CAPABILITY_REFERENCE,
  CONTRACT_GET_LIMITS,
  CONTRACT_GET_PROVIDER_ID,
  CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
  CONTRACTS_BROWSE_LIMITS,
  CONTRACTS_BROWSE_PROVIDER_ID,
} from "./contracts.mjs";
import {
  CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
  CONTRACTS_ANALYSIS_GROUPS,
  CONTRACTS_ANALYSIS_LIMITS,
  CONTRACTS_ANALYSIS_MEASURES,
  CONTRACTS_ANALYSIS_PROVIDER_ID,
} from "./contracts_analysis.mjs";
import {
  PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS,
  PROCUREMENT_OVERSIGHT_AVAILABILITY,
  PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_LIMITS,
  PROCUREMENT_OVERSIGHT_PROVIDER_ID,
  PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
} from "./procurement_oversight.mjs";
import {
  VENDOR_PAYMENTS_AVAILABILITY,
  VENDOR_PAYMENTS_CAPABILITY_REFERENCE,
  VENDOR_PAYMENTS_LIMITS,
  VENDOR_PAYMENTS_MATCHES,
  VENDOR_PAYMENTS_PROVIDER_ID,
  VENDOR_PAYMENTS_REPRESENTATIONS,
} from "./vendor_payments.mjs";
import {
  REGISTERED_AMOUNT,
  VENDOR_CONTRACT_RECORD_AVAILABILITY,
  VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE,
  VENDOR_CONTRACT_RECORD_LIMITS,
  VENDOR_CONTRACT_RECORD_MATCHES,
  VENDOR_CONTRACT_RECORD_PROVIDER_ID,
  VENDOR_CONTRACT_RECORD_REPRESENTATIONS,
} from "./vendor_contract_record.mjs";
import {
  BID_OPENINGS_AGENCIES,
  BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE,
  BID_OPENINGS_BROWSE_LIMITS,
  BID_OPENINGS_BROWSE_PROVIDER_ID,
  BID_OPENINGS_BROWSE_REPRESENTATIONS,
} from "./bid_openings.mjs";
import {
  CAPITAL_PROJECT_AVAILABILITY,
  CAPITAL_PROJECT_CAPABILITY_REFERENCE,
  CAPITAL_PROJECT_LIMITS,
  CAPITAL_PROJECT_MATCHES,
  CAPITAL_PROJECT_PROVIDER_ID,
  CAPITAL_PROJECT_REPRESENTATIONS,
} from "./capital_projects.mjs";
import {
  CONTRACTS_ENDING_AVAILABILITY,
  CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE,
  CONTRACTS_ENDING_BROWSE_LIMITS,
  CONTRACTS_ENDING_BROWSE_PROVIDER_ID,
  CONTRACTS_ENDING_BROWSE_REPRESENTATIONS,
} from "./contracts_ending.mjs";
import {
  LEAD_CASE_LABELS,
  LEAD_CASES_CAPABILITY_REFERENCE,
  LEAD_CASES_PROVIDER_ID,
  LEAD_CASES_REPRESENTATIONS,
  LEAD_GET_CAPABILITY_REFERENCE,
  LEAD_GET_PROVIDER_ID,
  LEAD_GET_REPRESENTATIONS,
  LEAD_MATCH_STATUSES,
  LEAD_MISMATCH_KINDS,
  LEAD_RECORD_KINDS,
  LEADS_AVAILABILITY,
  LEADS_LIMITS,
  LEADS_LIST_CAPABILITY_REFERENCE,
  LEADS_LIST_PROVIDER_ID,
  LEADS_LIST_REPRESENTATIONS,
} from "./leads.mjs";
import {
  MTA_CONTRACTS_AVAILABILITY,
  MTA_CONTRACTS_CAPABILITY_REFERENCE,
  MTA_CONTRACTS_LIMITS,
  MTA_CONTRACTS_PROVIDER_ID,
  MTA_CONTRACTS_REPRESENTATIONS,
  MTA_ENTRY_KINDS,
} from "./mta_contracts.mjs";
import {
  PEOPLE_GET_CAPABILITY_REFERENCE,
  PEOPLE_GET_LIMITS,
  PEOPLE_GET_PROVIDER_ID,
  ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE,
  ORGANIZATIONS_BROWSE_LIMITS,
  ORGANIZATIONS_BROWSE_PROVIDER_ID,
  PEOPLE_ORGANIZATION_ROW_KINDS,
} from "./people_organizations.mjs";
import {
  MEETING_GET_CAPABILITY_REFERENCE,
  MEETING_GET_LIMITS,
  MEETING_GET_PROVIDER_ID,
  MEETING_GET_REPRESENTATIONS,
  MEETINGS_BROWSE_CAPABILITY_REFERENCE,
  MEETINGS_BROWSE_LIMITS,
  MEETINGS_BROWSE_PROVIDER_ID,
  MEETINGS_BROWSE_ACTIVITY,
  MEETINGS_BROWSE_SPEAKING_RIGHTS,
  MEETINGS_BROWSE_OBSERVER_ACCESS,
  MEETINGS_BROWSE_REPRESENTATIONS,
} from "./meetings.mjs";
import {
  RULES_BROWSE_CAPABILITY_REFERENCE,
  RULES_BROWSE_LIMITS,
  RULES_BROWSE_PROVIDER_ID,
  RULES_BROWSE_REPRESENTATIONS,
  RULES_BROWSE_STAGES,
} from "./rules.mjs";
import {
  EXAMS_BROWSE_CAPABILITY_REFERENCE,
  EXAMS_BROWSE_ELIGIBILITY,
  EXAMS_BROWSE_LIMITS,
  EXAMS_BROWSE_PROVIDER_ID,
  EXAMS_BROWSE_REPRESENTATIONS,
  EXAMS_BROWSE_STATUS_FILTERS,
} from "./exams.mjs";
import {
  LAND_FAMILY_FILTER_VALUES,
  LAND_PROCEDURE_FILTER_VALUES,
  LAND_PROJECT_GET_CAPABILITY_REFERENCE,
  LAND_PROJECT_GET_LIMITS,
  LAND_PROJECT_GET_PROVIDER_ID,
  LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE,
  LAND_PROJECTS_BROWSE_CORPUS,
  LAND_PROJECTS_BROWSE_LIMITS,
  LAND_PROJECTS_BROWSE_PROVIDER_ID,
  LAND_REGULATORY_EFFECT_FILTER_VALUES,
  LAND_STAGE_FILTER_VALUES,
} from "./land_projects.mjs";
import {
  LAND_DECISION_PATH_GET_CAPABILITY_REFERENCE,
  LAND_DECISION_PATH_GET_LIMITS,
  LAND_DECISION_PATH_GET_PROVIDER_ID,
} from "./land_decision_path.mjs";
import {
  DECLARED_CAPABILITY_GAPS,
  DECLARED_CAPABILITY_GAPS_SCHEMA,
  validateDeclaredCapabilityGaps,
} from "./declared_gaps.mjs";
import { CITED_RETRIEVAL_OUTPUT_SCHEMA } from "../worker/src/cited_retrieval.mjs";
import { SEMANTIC_SOURCE_FAMILIES } from "../worker/src/semantic_candidates.mjs";

export const MCP_NOTICE_SEARCH_DEFAULT_LIMIT = 15;
export const MCP_PUBLIC_READ_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const MCP_OPEN_WORLD_READ_ANNOTATIONS = Object.freeze({
  ...MCP_PUBLIC_READ_ANNOTATIONS,
  openWorldHint: true,
});
const MCP_MUTATION_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

export const MCP_NOTICE_SEARCH_ADAPTER = Object.freeze({
  id: "mcp.search_notices@1",
  capabilityReference: NOTICE_SEARCH_CAPABILITY_REFERENCE,
  providerId: NOTICE_SEARCH_PROVIDER_ID,
  route: "POST /mcp",
  tool: "search_notices",
  surface: "MCP",
});

export const MCP_FEDERATED_SEARCH_ADAPTER = Object.freeze({
  id: "mcp.search_federated@1",
  capabilityReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
  providerId: FEDERATED_SEARCH_PROVIDER_ID,
  route: "POST /mcp",
  tool: "search_federated",
  surface: "MCP",
});

export const MCP_NOTICE_GET_ADAPTER = Object.freeze({
  id: "mcp.get_notice@1",
  capabilityReference: NOTICE_GET_CAPABILITY_REFERENCE,
  providerId: NOTICE_GET_PROVIDER_ID,
  route: "POST /mcp",
  tool: "get_notice",
  surface: "MCP",
  representations: NOTICE_GET_REPRESENTATIONS,
});

export const MCP_ENTITY_DOSSIER_ADAPTER = Object.freeze({
  id: "mcp.get_entity_dossier@1",
  capabilityReference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
  providerId: ENTITY_DOSSIER_PROVIDER_ID,
  route: "POST /mcp",
  tool: "get_entity_dossier",
  surface: "MCP",
});

export const MCP_ENTITY_RELATIONSHIPS_ADAPTER = Object.freeze({
  id: "mcp.get_entity_relationships@1",
  capabilityReference: ENTITY_RELATIONSHIPS_CAPABILITY_REFERENCE,
  providerId: ENTITY_RELATIONSHIPS_PROVIDER_ID,
  route: "POST /mcp",
  tool: "get_entity_relationships",
  surface: "MCP",
});

export const MCP_CONTRACT_GET_ADAPTER = Object.freeze({
  id: "mcp.get_contract@1",
  capabilityReference: CONTRACT_GET_CAPABILITY_REFERENCE,
  providerId: CONTRACT_GET_PROVIDER_ID,
  route: "POST /mcp",
  tool: "get_contract",
  surface: "MCP",
});

export const MCP_CONTRACTS_BROWSE_ADAPTER = Object.freeze({
  id: "mcp.browse_contracts@1",
  capabilityReference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
  providerId: CONTRACTS_BROWSE_PROVIDER_ID,
  route: "POST /mcp",
  tool: "browse_contracts",
  surface: "MCP",
});

export const MCP_CONTRACTS_ANALYSIS_ADAPTER = Object.freeze({
  id: "mcp.analyze_contracts@1",
  capabilityReference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
  providerId: CONTRACTS_ANALYSIS_PROVIDER_ID,
  route: "POST /mcp",
  tool: "analyze_contracts",
  surface: "MCP",
});

export const MCP_VENDOR_PAYMENTS_ADAPTER = Object.freeze({ id: "mcp.get_vendor_payments@1", capabilityReference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE, providerId: VENDOR_PAYMENTS_PROVIDER_ID, route: "POST /mcp", tool: "get_vendor_payments", surface: "MCP", representations: VENDOR_PAYMENTS_REPRESENTATIONS });
export const MCP_VENDOR_CONTRACT_RECORD_ADAPTER = Object.freeze({ id: "mcp.get_vendor_contract_record@1", capabilityReference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE, providerId: VENDOR_CONTRACT_RECORD_PROVIDER_ID, route: "POST /mcp", tool: "get_vendor_contract_record", surface: "MCP", representations: VENDOR_CONTRACT_RECORD_REPRESENTATIONS });
export const MCP_BID_OPENINGS_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_bid_openings@1", capabilityReference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE, providerId: BID_OPENINGS_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_bid_openings", surface: "MCP", representations: BID_OPENINGS_BROWSE_REPRESENTATIONS });
export const MCP_CONTRACTS_ENDING_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_contracts_ending@1", capabilityReference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE, providerId: CONTRACTS_ENDING_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_contracts_ending", surface: "MCP", representations: CONTRACTS_ENDING_BROWSE_REPRESENTATIONS });
export const MCP_CAPITAL_PROJECT_ADAPTER = Object.freeze({ id: "mcp.get_capital_project@1", capabilityReference: CAPITAL_PROJECT_CAPABILITY_REFERENCE, providerId: CAPITAL_PROJECT_PROVIDER_ID, route: "POST /mcp", tool: "get_capital_project", surface: "MCP", representations: CAPITAL_PROJECT_REPRESENTATIONS });
export const MCP_MTA_CONTRACTS_ADAPTER = Object.freeze({ id: "mcp.get_mta_contracts@1", capabilityReference: MTA_CONTRACTS_CAPABILITY_REFERENCE, providerId: MTA_CONTRACTS_PROVIDER_ID, route: "POST /mcp", tool: "get_mta_contracts", surface: "MCP", representations: MTA_CONTRACTS_REPRESENTATIONS });
export const MCP_PROCUREMENT_OVERSIGHT_ADAPTER = Object.freeze({ id: "mcp.get_procurement_oversight@1", capabilityReference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE, providerId: PROCUREMENT_OVERSIGHT_PROVIDER_ID, route: "POST /mcp", tool: "get_procurement_oversight", surface: "MCP", representations: PROCUREMENT_OVERSIGHT_REPRESENTATIONS });
export const MCP_LEADS_LIST_ADAPTER = Object.freeze({ id: "mcp.list_leads@1", capabilityReference: LEADS_LIST_CAPABILITY_REFERENCE, providerId: LEADS_LIST_PROVIDER_ID, route: "POST /mcp", tool: "list_leads", surface: "MCP", representations: LEADS_LIST_REPRESENTATIONS });
export const MCP_LEAD_GET_ADAPTER = Object.freeze({ id: "mcp.get_lead@1", capabilityReference: LEAD_GET_CAPABILITY_REFERENCE, providerId: LEAD_GET_PROVIDER_ID, route: "POST /mcp", tool: "get_lead", surface: "MCP", representations: LEAD_GET_REPRESENTATIONS });
export const MCP_LEAD_CASES_ADAPTER = Object.freeze({ id: "mcp.get_case@1", capabilityReference: LEAD_CASES_CAPABILITY_REFERENCE, providerId: LEAD_CASES_PROVIDER_ID, route: "POST /mcp", tool: "get_case", surface: "MCP", representations: LEAD_CASES_REPRESENTATIONS });
export const MCP_PEOPLE_GET_ADAPTER = Object.freeze({ id: "mcp.get_person_or_organization@1", capabilityReference: PEOPLE_GET_CAPABILITY_REFERENCE, providerId: PEOPLE_GET_PROVIDER_ID, route: "POST /mcp", tool: "get_person_or_organization", surface: "MCP" });
export const MCP_ORGANIZATIONS_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_organizations@1", capabilityReference: ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE, providerId: ORGANIZATIONS_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_organizations", surface: "MCP" });
export const MCP_MEETING_GET_ADAPTER = Object.freeze({ id: "mcp.get_meeting@1", capabilityReference: MEETING_GET_CAPABILITY_REFERENCE, providerId: MEETING_GET_PROVIDER_ID, route: "POST /mcp", tool: "get_meeting", surface: "MCP", representations: MEETING_GET_REPRESENTATIONS });
export const MCP_MEETINGS_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_meetings@1", capabilityReference: MEETINGS_BROWSE_CAPABILITY_REFERENCE, providerId: MEETINGS_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_meetings", surface: "MCP", representations: MEETINGS_BROWSE_REPRESENTATIONS });
export const MCP_RULES_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_rules@1", capabilityReference: RULES_BROWSE_CAPABILITY_REFERENCE, providerId: RULES_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_rules", surface: "MCP", representations: RULES_BROWSE_REPRESENTATIONS });
export const MCP_EXAMS_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_exams@1", capabilityReference: EXAMS_BROWSE_CAPABILITY_REFERENCE, providerId: EXAMS_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_exams", surface: "MCP", representations: EXAMS_BROWSE_REPRESENTATIONS });
export const MCP_LAND_PROJECT_GET_ADAPTER = Object.freeze({ id: "mcp.get_land_project@1", capabilityReference: LAND_PROJECT_GET_CAPABILITY_REFERENCE, providerId: LAND_PROJECT_GET_PROVIDER_ID, route: "POST /mcp", tool: "get_land_project", surface: "MCP" });
export const MCP_LAND_PROJECTS_BROWSE_ADAPTER = Object.freeze({ id: "mcp.browse_land_projects@1", capabilityReference: LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE, providerId: LAND_PROJECTS_BROWSE_PROVIDER_ID, route: "POST /mcp", tool: "browse_land_projects", surface: "MCP" });
export const MCP_LAND_DECISION_PATH_GET_ADAPTER = Object.freeze({ id: "mcp.get_land_decision_path@1", capabilityReference: LAND_DECISION_PATH_GET_CAPABILITY_REFERENCE, providerId: LAND_DECISION_PATH_GET_PROVIDER_ID, route: "POST /mcp", tool: "get_land_decision_path", surface: "MCP" });

const NOTICE_SEARCH_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["terms_used", "total_matches", "retrieval", "results"],
  properties: {
    terms_used: { type: "array", items: { type: "string" } },
    total_matches: { type: "integer", minimum: 0, description: "Every notice matching the filters, not only the rows on this page." },
    counts: {
      type: "object",
      additionalProperties: false,
      required: ["by", "groups", "groups_total"],
      properties: {
        by: { type: "string", enum: [...NOTICE_SEARCH_COUNT_GROUPS] },
        groups: {
          type: "array",
          maxItems: NOTICE_SEARCH_INPUT_BOUNDS.maximumCountGroups,
          items: {
            type: "object", additionalProperties: false, required: ["label", "count"],
            properties: { label: { type: "string" }, count: { type: "integer", minimum: 1 } },
          },
        },
        groups_total: { type: "integer", minimum: 0 },
      },
    },
    coverage: {
      type: "object",
      additionalProperties: false,
      required: ["published_from", "published_to"],
      description: "First and last publication dates the search covers.",
      properties: { published_from: { type: ["string", "null"] }, published_to: { type: ["string", "null"] } },
    },
    pagination: {
      type: "object",
      additionalProperties: false,
      required: ["limit", "offset", "returned", "truncated", "next_cursor"],
      properties: {
        limit: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
        returned: { type: "integer", minimum: 0 },
        truncated: { type: "boolean" },
        next_cursor: { type: ["string", "null"] },
      },
    },
    retrieval: {
      type: "object",
      additionalProperties: false,
      required: ["method", "fallback_reason", "duration_ms", "rows_read", "result_count"],
      properties: {
        method: { type: "string" },
        fallback_reason: { type: ["string", "null"] },
        duration_ms: { type: "number", minimum: 0 },
        rows_read: { type: ["number", "null"], minimum: 0 },
        result_count: { type: "integer", minimum: 0 },
      },
    },
    results: { type: "array", maxItems: NOTICE_SEARCH_LIMITS.maximum, items: { type: "object" } },
  },
});
const ENTITY_DOSSIER_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["capability_reference", "availability", "dossier", "error"],
  properties: {
    capability_reference: { type: "string", const: ENTITY_DOSSIER_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    dossier: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const NOTICE_GET_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["capability_reference", "availability", "notice", "source", "generated_at", "stale", "citation", "error"],
  properties: {
    capability_reference: { type: "string", const: NOTICE_GET_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    notice: { type: ["object", "null"] },
    source: { type: ["string", "null"] },
    generated_at: { type: ["string", "null"] },
    stale: { type: ["boolean", "null"] },
    citation: NOTICE_GET_CITATION_OUTPUT_SCHEMA,
    extracted: { type: "object", description: "Attachments, attachment text and extracted facts. truncated_fields names any text cut to fit." },
    error: { type: ["string", "null"] },
  },
});
const ENTITY_RELATIONSHIPS_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["capability_reference", "availability", "graph", "error"],
  properties: {
    capability_reference: { type: "string", const: ENTITY_RELATIONSHIPS_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    graph: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const CONTRACT_GET_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["capability_reference", "availability", "contract", "error"],
  properties: {
    capability_reference: { type: "string", const: CONTRACT_GET_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    contract: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const CONTRACTS_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "pagination", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: CONTRACTS_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: CONTRACTS_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 },
    pagination: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
    bid_openings: { type: "object", description: "Present only when nothing matched and a bid opening has the number searched for; names the tool and arguments that read it." },
  },
});
const PEOPLE_GET_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "person_or_organization", "error"],
  properties: {
    capability_reference: { type: "string", const: PEOPLE_GET_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    person_or_organization: { type: ["object", "null"] }, freshness: { type: ["object", "null"] }, error: { type: ["string", "null"] },
  },
});
const ORGANIZATIONS_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "pagination", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: ORGANIZATIONS_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 }, pagination: { type: ["object", "null"] }, coverage: { type: ["object", "null"] }, freshness: { type: ["object", "null"] }, error: { type: ["string", "null"] },
  },
});
const MEETINGS_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "pagination", "filters", "applied_filters", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: MEETINGS_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: MEETINGS_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 },
    pagination: { type: ["object", "null"] },
    filters: { type: ["object", "null"] },
    applied_filters: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const RULES_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "stage_counts", "agencies", "pagination", "filters", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: RULES_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: RULES_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 },
    stage_counts: { type: ["object", "null"] },
    agencies: { type: ["array", "null"], items: { type: "object" } },
    related_language: { type: ["object", "null"] },
    pagination: { type: ["object", "null"] },
    filters: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const EXAMS_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "status_counts", "pagination", "filters", "source_check", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: EXAMS_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: EXAMS_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 },
    status_counts: { type: ["object", "null"] },
    interests: { type: ["array", "null"], items: { type: "object" } },
    pagination: { type: ["object", "null"] },
    filters: { type: ["object", "null"] },
    source_check: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const VENDOR_PAYMENT_YEARS_SCHEMA = Object.freeze({
  type: "array",
  items: {
    type: "object", required: ["fiscal_year", "payments", "amount_usd"],
    properties: {
      fiscal_year: { type: "integer", description: "The year it ends: fiscal 2026 ran July 1, 2025 through June 30, 2026." },
      complete: { type: "boolean", description: "False while the City is still paying in that year." },
      payments: { type: "integer", description: "How many payments." },
      amount_usd: { type: "string", description: "Dollars paid, exact, with two decimals." },
    },
  },
});
const VENDOR_PAYMENTS_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "company", "measure", "matched_by", "payments", "matches", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: VENDOR_PAYMENTS_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...VENDOR_PAYMENTS_AVAILABILITY] },
    company: { type: "string" },
    measure: {
      type: "object", required: ["id", "label", "definition"],
      properties: { id: { type: "string", const: "money_paid" }, label: { type: "string" }, definition: { type: "string" } },
    },
    matched_by: { type: ["string", "null"], enum: [...VENDOR_PAYMENTS_MATCHES, null] },
    payments: {
      type: ["object", "null"],
      properties: {
        name: { type: "string" }, slug: { type: "string" }, printed_names: { type: "array" },
        lead_year: { type: "object" }, total: { type: "object" },
        by_year: VENDOR_PAYMENT_YEARS_SCHEMA,
        related_payees: { type: "array", maxItems: VENDOR_PAYMENTS_LIMITS.maximumRelatedPayees },
        related_payees_note: { type: ["string", "null"] },
        record: { type: "object" },
      },
    },
    matches: {
      type: ["array", "null"], maxItems: VENDOR_PAYMENTS_LIMITS.maximumMatches,
      items: { type: "object", required: ["name", "slug", "by_year"], properties: { name: { type: "string" }, slug: { type: "string" }, by_year: VENDOR_PAYMENT_YEARS_SCHEMA } },
    },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const VENDOR_CONTRACT_RECORD_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "company", "measure", "matched_by", "record", "matches", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...VENDOR_CONTRACT_RECORD_AVAILABILITY] },
    company: { type: "string" },
    measure: {
      type: "object", required: ["id", "label", "definition"],
      properties: { id: { type: "string", const: REGISTERED_AMOUNT.id }, label: { type: "string" }, definition: { type: "string" } },
    },
    matched_by: { type: ["string", "null"], enum: [...VENDOR_CONTRACT_RECORD_MATCHES, null] },
    record: { type: ["object", "null"], description: "The company's contract record. Registered amounts are ceilings, not money paid. Strata are not added together." },
    matches: { type: ["array", "null"], maxItems: VENDOR_CONTRACT_RECORD_LIMITS.maximumMatches, items: { type: "object" } },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const BID_OPENINGS_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "company", "pagination", "filters", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: BID_OPENINGS_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 },
    company: { type: ["object", "null"] },
    pagination: { type: ["object", "null"] },
    filters: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const CONTRACTS_ENDING_FIGURES = Object.freeze({ entries: { type: "integer" }, contract_amount: { type: "string" }, entries_without_a_contract_amount: { type: "integer" } });
const CONTRACTS_ENDING_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "request", "contracts", "matched", "matched_note", "next_offset", "summary", "coverage", "source", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...CONTRACTS_ENDING_AVAILABILITY] },
    request: { type: "object" },
    contracts: {
      type: ["array", "null"], maxItems: CONTRACTS_ENDING_BROWSE_LIMITS.maximum,
      items: {
        type: "object",
        required: ["contract_id", "agency", "vendor", "end_date", "contract_amount", "source_url"],
        properties: {
          contract_id: { type: "string" }, epin: { type: ["string", "null"] }, title: { type: ["string", "null"] },
          agency: { type: "string" }, vendor: { type: ["string", "null"] }, industry: { type: ["string", "null"] },
          end_date: { type: "string", description: "The latest registered end date." },
          end_date_source: { type: "string", enum: ["contract", "revision"] },
          contract_amount: { type: ["string", "null"], description: "Exact dollars. Null when the file holds only changes to the contract." },
          latest_action_amount: { type: ["string", "null"], description: "The amount of the latest action alone, not of the contract." },
          months_until_end: { type: "integer", minimum: 1, maximum: 12 },
          registered_as_renewal: { type: ["boolean", "null"], description: "Whether the contract's own row prints the method Renewal. Null when that row is not in the file." },
          holder_contracts_with_agency: { type: ["integer", "null"], description: "Registered contracts in the whole file with this vendor and agency as printed, this one included." },
          source_url: { type: "string" },
        },
      },
    },
    matched: { type: ["integer", "null"], minimum: 0 },
    matched_note: { type: ["string", "null"], description: "Why matched is null." },
    next_offset: { type: ["integer", "null"], minimum: 1 },
    summary: {
      type: ["object", "null"], description: "Only without an agency or industry, at offset 0. Its figures are for all twelve months.",
      properties: {
        figures_are_for: { type: "string" },
        totals: { type: "object", properties: CONTRACTS_ENDING_FIGURES },
        by_months_until_end: { type: "array", items: { type: "object", properties: CONTRACTS_ENDING_FIGURES } },
        agencies_with_the_most_contracts: { type: "array", maxItems: CONTRACTS_ENDING_BROWSE_LIMITS.summaryAgencies, items: { type: "object", properties: CONTRACTS_ENDING_FIGURES } },
        agencies_in_all: { type: "integer" },
        industries: { type: "array", items: { type: "object", properties: CONTRACTS_ENDING_FIGURES } },
      },
    },
    coverage: { type: ["object", "null"] },
    source: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const MTA_CONTRACTS_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "asked", "entry", "companies", "results", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: MTA_CONTRACTS_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...MTA_CONTRACTS_AVAILABILITY] },
    asked: { type: "object" },
    entry: {
      type: ["object", "null"],
      properties: {
        id: { type: "string" }, url: { type: "string" }, kind: { type: "string", enum: [...MTA_ENTRY_KINDS] },
        number: { type: ["string", "null"], description: "The contract number as the State printed it." },
        company: { type: "string" }, description: { type: "string" },
        note: { type: ["string", "null"], description: "Why a yearly record has no usable contract number." },
        lines: { type: "array", maxItems: MTA_CONTRACTS_LIMITS.maximumLines, items: { type: "object" }, description: "One line for each year the State listed it, newest first. dates_read_as is our reading of a date printed with a year such as 0017." },
        same_number: { type: "array", items: { type: "object" }, description: "Contracts of other companies under the same number." },
        other_years: { type: "array", items: { type: "object" }, description: "Records of other years that may be the same contract. A lead, never counted." },
        source: { type: "object" }, record: { type: "object" },
      },
    },
    companies: {
      type: ["object", "null"],
      properties: {
        matching: { type: "integer" },
        items: { type: "array", maxItems: MTA_CONTRACTS_LIMITS.maximumCompanies, items: { type: "object", required: ["name", "url", "contracts", "records_without_number", "by_year"], properties: {
          name: { type: "string" }, url: { type: "string" }, contracts: { type: "integer" }, records_without_number: { type: "integer" },
          by_year: { type: "array", description: "What the MTA reported spending with the company in each year, over every row of that year.", items: { type: "object", required: ["fiscal_year", "spent_usd", "rows"], properties: { fiscal_year: { type: "integer" }, spent_usd: { type: "number" }, rows: { type: "integer" } } } },
        } } },
      },
    },
    results: {
      type: ["object", "null"],
      properties: {
        contracts: { type: "integer", description: "Contracts with a number that match." },
        records_without_number: { type: "integer", description: "Yearly records without one that match. Not contracts, so never add the two." },
        items: { type: "array", maxItems: MTA_CONTRACTS_LIMITS.maximumResults, items: { type: "object" } },
      },
    },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const CAPITAL_PROJECT_BUDGETS_SCHEMA = Object.freeze({
  type: "array",
  items: {
    type: "object", required: ["label", "reports", "managing_agency", "total_budget_usd"],
    properties: {
      label: { type: "string", description: "The City reports that gave this figure, in words." },
      reports: { type: "array", items: { type: "string", pattern: "^[0-9]{6}$" }, description: "The same reports as year and month: 202609 is the September 2026 report." },
      managing_agency: { type: "string" },
      total_budget_usd: { type: "integer", description: "Total budget in whole dollars." },
    },
  },
});
const CAPITAL_PROJECT_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "project", "matched_by", "history", "matches", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: CAPITAL_PROJECT_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...CAPITAL_PROJECT_AVAILABILITY] },
    project: { type: "string" },
    matched_by: { type: ["string", "null"], enum: [...CAPITAL_PROJECT_MATCHES, null] },
    history: {
      type: ["object", "null"],
      properties: {
        fms_id: { type: "string", description: "The City's budget number for the project." }, name: { type: "string" }, url: { type: "string" },
        change: { type: "object", description: "First, latest and highest budget, with the report each came from." },
        budgets: CAPITAL_PROJECT_BUDGETS_SCHEMA,
        works: { type: "array", maxItems: CAPITAL_PROJECT_LIMITS.maximumWorks, description: "The projects this budget pays for, each with every completion date the City gave and its other budgets." },
        source: { type: "object" }, record: { type: "object" },
      },
    },
    matches: {
      type: ["array", "null"], maxItems: CAPITAL_PROJECT_LIMITS.maximumMatches,
      items: { type: "object", required: ["fms_id", "name", "url", "budgets"], properties: { fms_id: { type: "string" }, name: { type: "string" }, url: { type: "string" }, budgets: CAPITAL_PROJECT_BUDGETS_SCHEMA } },
    },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const LEAD_LABEL_COUNTS = Object.freeze({
  type: ["object", "null"], description: "How many rows of the count carry each label. Null where the study labels no row.",
  properties: Object.fromEntries(LEAD_MATCH_STATUSES.map((status) => [status, { type: "integer", minimum: 0 }])),
});
const LEAD_LABEL_MEANINGS_SCHEMA = Object.freeze({ type: "object", description: "What each label says and does not say.", properties: Object.fromEntries(LEAD_MATCH_STATUSES.map((status) => [status, { type: "string" }])) });
const LEAD_READINGS = Object.freeze({ type: "array", items: { type: "object", required: ["source", "publisher", "url", "read_on"], properties: { source: { type: "string" }, publisher: { type: "string" }, url: { type: "string" }, read_on: { type: "string", description: "The day the source was read." } } } });
const LEAD_CONTEXT_PROPERTIES = Object.freeze({
  slug: { type: "string" },
  title: { type: "string", description: "The lead in one sentence, with its count." },
  page_url: { type: "string", description: "The lead's permanent address." },
  count: { type: "number", minimum: 0 },
  out_of: { type: "number", minimum: 0, description: "The whole the count is part of: what the study could read." },
  out_of_label: { type: "string" },
  record_kinds: { type: "array", minItems: 2, maxItems: 2, items: { type: "string", enum: [...LEAD_RECORD_KINDS] } },
  mismatch_kind: { type: "string", enum: [...LEAD_MISMATCH_KINDS] },
  labels: LEAD_LABEL_COUNTS,
  does_not_show: { type: "array", items: { type: "string" }, description: "What the count leaves open." },
});
const LEAD_CONTEXT_REQUIRED = Object.freeze(["slug", "title", "page_url", "count", "out_of", "out_of_label", "record_kinds", "mismatch_kind", "labels", "does_not_show"]);
const LEADS_LIST_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "request", "note", "generated_at", "label_meanings", "record_kinds", "mismatch_kinds", "crossings", "crossings_planned", "matched", "leads", "next_offset", "error"],
  properties: {
    capability_reference: { type: "string", const: LEADS_LIST_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...LEADS_AVAILABILITY] },
    request: { type: "object" },
    note: { type: "string", description: "A lead is a reason to look, not a finding about a party." },
    generated_at: { type: "string", description: "The day the lead file was written." },
    label_meanings: LEAD_LABEL_MEANINGS_SCHEMA,
    record_kinds: { type: "array", items: { type: "string" } },
    mismatch_kinds: { type: "array", items: { type: "string" } },
    crossings: { type: "array", description: "How many leads read each pair of record kinds together, over the whole file.", items: { type: "object", required: ["record_kinds", "leads"], properties: { record_kinds: { type: "array", items: { type: "string" } }, leads: { type: "integer", minimum: 1 } } } },
    crossings_planned: { type: "array", description: "Pairs of record kinds that no study reads together yet. They hold no count.", items: { type: "object", properties: { a: { type: "string" }, b: { type: "string" }, label: { type: "string" }, would_show: { type: "string" } } } },
    matched: { type: "integer", minimum: 0 },
    leads: {
      type: "array", maxItems: LEADS_LIMITS.maximum,
      items: {
        type: "object",
        required: [...LEAD_CONTEXT_REQUIRED, "ordinary_explanations", "what_was_read", "cases_published"],
        properties: { ...LEAD_CONTEXT_PROPERTIES, ordinary_explanations: { type: "array", items: { type: "string" } }, what_was_read: LEAD_READINGS, cases_published: { type: "boolean", description: "Whether case files were published when the lead file was written." } },
      },
    },
    next_offset: { type: ["integer", "null"], minimum: 1 },
    error: { type: ["string", "null"] },
  },
});
const LEAD_GET_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "request", "note", "label_meanings", "lead", "error"],
  properties: {
    capability_reference: { type: "string", const: LEAD_GET_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...LEADS_AVAILABILITY] },
    request: { type: "object" },
    note: { type: "string", description: "A lead is a reason to look, not a finding about a party." },
    label_meanings: LEAD_LABEL_MEANINGS_SCHEMA,
    lead: {
      type: ["object", "null"],
      required: [...LEAD_CONTEXT_REQUIRED, "parts", "ordinary_explanations", "would_settle_it", "what_was_read", "receipts", "cases", "cases_url"],
      properties: {
        ...LEAD_CONTEXT_PROPERTIES,
        schema: { type: "string" }, generated_at: { type: "string" }, title_template: { type: "string" },
        figures: { type: "object", description: "Every number the sentences use, each with its unit." },
        status_counts: LEAD_LABEL_COUNTS,
        parts: { type: "array", description: "The parts of out_of. They add up to it.", items: { type: "object", required: ["label", "value", "tone"], properties: { label: { type: "string" }, value: { type: "number" }, tone: { type: "string" } } } },
        rule: { type: "object", properties: { citation: { type: "string" }, text: { type: "string" }, url: { type: "string" } } },
        ordinary_explanations: { type: "array", items: { type: "string" } },
        would_settle_it: { type: "array", items: { type: "string" } },
        what_was_read: LEAD_READINGS,
        receipts: { type: "array", items: { type: "object", properties: { schema: { type: "string" }, sha256: { type: "string" } } } },
        cases: { type: "object", properties: { available: { type: "boolean" }, count: { type: ["integer", "null"] }, file: { type: ["string", "null"] } } },
        cases_url: { type: "string" },
        oversight_indicator: { type: "string" },
        narratives: { type: "array", items: { type: "string" } },
      },
    },
    error: { type: ["string", "null"] },
  },
});
const LEAD_CASE_SIDES = Object.freeze({ type: "array", minItems: 1, maxItems: 2, items: { type: "object", properties: { record_kind: { type: "string" }, source: { type: "string" }, publisher: { type: "string" }, record_url: { type: "string" }, read_on: { type: "string" }, fields: { type: "array", items: { type: "object", properties: { name: { type: "string" }, label: { type: "string" }, value: { type: ["string", "number", "boolean"] } } } } } } });
const LEAD_CASE_PART_PROPERTIES = Object.freeze({
  label: { type: "string", enum: [...LEAD_CASE_LABELS] },
  statement: { type: "string" },
  sides: LEAD_CASE_SIDES,
  differs: { type: "array", items: { type: "string" }, description: "The names of the fields that disagree." },
  timeline: { type: "array", items: { type: "object", properties: { date: { type: "string" }, event: { type: "string" }, source: { type: "string" } } } },
  ordinary_explanation: { type: ["string", "null"] },
  would_settle_it: { type: ["string", "null"] },
});
const LEAD_CASES_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "request", "note", "label_meanings", "available", "reason", "lead", "input_sha256", "input_path", "published", "case_count", "page", "pages", "page_size", "order", "read_on", "cases", "case", "rows_withheld", "next_page", "error"],
  properties: {
    capability_reference: { type: "string", const: LEAD_CASES_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...LEADS_AVAILABILITY] },
    request: { type: "object" },
    note: { type: "string", description: "A lead is a reason to look, not a finding about a party." },
    label_meanings: LEAD_LABEL_MEANINGS_SCHEMA,
    available: { type: "boolean", description: "False when no case can be read. reason says why." },
    reason: { type: ["string", "null"] },
    lead: { type: ["object", "null"], description: "The lead the case or cases belong to.", required: [...LEAD_CONTEXT_REQUIRED], properties: LEAD_CONTEXT_PROPERTIES },
    input_sha256: { type: ["string", "null"], description: "The SHA-256 of the case index that was read." },
    input_path: { type: ["string", "null"] },
    published: { type: ["object", "null"], properties: { generated_at: { type: ["string", "null"] }, build_commit: { type: ["string", "null"] } } },
    case_count: { type: ["integer", "null"], minimum: 0, description: "Null where nothing was counted. It is never zero-filled." },
    page: { type: ["integer", "null"], minimum: 1 },
    pages: { type: ["integer", "null"], minimum: 1 },
    page_size: { type: ["integer", "null"] },
    order: { type: ["string", "null"] },
    read_on: { type: ["string", "null"], description: "The day the source behind the cases was read." },
    cases: {
      type: ["array", "null"], maxItems: LEADS_LIMITS.casePageSize, description: "Null, never an empty list, when no case can be read.",
      items: {
        type: "object",
        required: ["id", "lead", "label", "statement", "case_url"],
        properties: { id: { type: "string" }, lead: { type: "string" }, label: { type: "string", enum: [...LEAD_CASE_LABELS] }, date: { type: ["string", "null"] }, title: { type: ["string", "null"] }, agency: { type: ["string", "null"] }, statement: { type: "string" }, sides: { type: ["integer", "null"] }, record_url: { type: ["string", "null"] }, case_url: { type: "string" } },
      },
    },
    case: {
      type: ["object", "null"],
      required: ["id", "lead", "label", "statement", "sides"],
      properties: {
        id: { type: "string" }, lead: { type: "string" }, mismatch_kind: { type: ["string", "null"] }, case_url: { type: "string" },
        ...LEAD_CASE_PART_PROPERTIES,
        searched: { type: "array" }, sources: LEAD_READINGS,
        also: { type: "array", description: "The same record as a case of another lead.", items: { type: "object", properties: { lead: { type: "string" }, page_url: { type: ["string", "null"] }, ...LEAD_CASE_PART_PROPERTIES } } },
      },
    },
    rows_withheld: { type: "integer", minimum: 0, description: "Rows left out because their label is not one a case may carry." },
    next_page: { type: ["integer", "null"], minimum: 2 },
    error: { type: ["string", "null"] },
  },
});
const PROCUREMENT_OVERSIGHT_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "indicator", "indicators", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: [...PROCUREMENT_OVERSIGHT_AVAILABILITY] },
    indicator: { type: ["string", "null"], enum: [...PROCUREMENT_OVERSIGHT_INDICATORS, null] },
    indicators: {
      type: ["array", "null"], maxItems: PROCUREMENT_OVERSIGHT_LIMITS.maximumIndicators,
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "title", "headline", "evidence", "vintage", "figures", "source", "records_read", "page_url"],
        properties: {
          id: { type: "string", enum: [...PROCUREMENT_OVERSIGHT_INDICATORS] },
          page_url: { type: "string", format: "uri", description: "Public page with this finding, its table, sources and a line to cite." },
          title: { type: "string" },
          headline: { type: "string" },
          evidence: {
            type: "object", additionalProperties: false,
            required: ["basis", "classification", "evidentiary_status", "scope_note"],
            properties: {
              basis: { type: "string", const: "full_population_receipt" },
              classification: { type: "string", const: "measured" },
              evidentiary_status: { type: "string", enum: [...PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES] },
              scope_note: { type: "string" },
              does_not_establish: { type: "array", items: { type: "string" } },
            },
          },
          records_read: { type: "object", minProperties: 1, additionalProperties: { type: "string" }, description: "Each source behind this finding with the day it was read, or its edition when it has no day." },
          vintage: { type: "object" },
          figures: { type: "object" },
          detail: { type: "object" },
          agency_rows: {
            type: "object", additionalProperties: false,
            required: ["source_vocabulary", "fields", "notes", "total", "offset", "rows"],
            properties: {
              source_vocabulary: { type: "string" },
              fields: { type: "object", additionalProperties: { type: "string" } },
              notes: { type: "array", items: { type: "string" } },
              total: { type: "integer", minimum: 0 },
              offset: { type: "integer", minimum: 0 },
              rows: { type: "array", items: {
                type: "object", required: ["agency"],
                properties: { agency: { type: "string" } },
                additionalProperties: { type: ["string", "number", "boolean", "null"] },
              } },
              message: { type: "string", description: "The finding has no row for the requested agency." },
            },
          },
          source: {
            type: "object", additionalProperties: false,
            required: ["publisher", "summary_schema", "receipt_schema", "receipt_sha256", "receipts"],
            properties: {
              publisher: { type: "string" },
              summary_schema: { type: "string" },
              receipt_schema: { type: "string" },
              receipt_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
              receipts: {
                type: "array", minItems: 1, maxItems: 8,
                items: {
                  type: "object", additionalProperties: false,
                  required: ["schema", "sha256"],
                  properties: { schema: { type: "string" }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" } },
                },
              },
            },
          },
        },
      },
    },
    coverage: {
      type: ["object", "null"],
      properties: {
        next_offset: { type: ["integer", "null"], description: "The offset for the next page of headline figures or agency rows. Null when none follow." },
        not_returned: {
          type: "array", maxItems: PROCUREMENT_OVERSIGHT_INDICATORS.length,
          description: "Every indicator left out of an answer without indicator.",
          items: {
            type: "object", additionalProperties: false, required: ["id", "title", "page_url"],
            properties: { id: { type: "string", enum: [...PROCUREMENT_OVERSIGHT_INDICATORS] }, title: { type: "string" }, page_url: { type: "string", format: "uri" } },
          },
        },
      },
    },
    freshness: { type: ["object", "null"], properties: {
      as_of: { type: "string", description: "The oldest day a source behind these findings was read." },
      published_on: { type: "string", description: "The day the figures were published." },
    } },
    error: { type: ["string", "null"] },
  },
});
const CONTRACTS_ANALYSIS_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "group_by", "measure", "groups", "denominator", "population", "coverage", "contract_detail", "filters", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    group_by: { type: "string", enum: CONTRACTS_ANALYSIS_GROUPS },
    measure: { type: "object" },
    groups: { type: ["array", "null"], maxItems: CONTRACTS_ANALYSIS_LIMITS.maximumGroups, items: { type: "object" } },
    denominator: { type: ["object", "null"] },
    population: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    contract_detail: { type: ["object", "null"] },
    filters: { type: ["object", "null"], properties: {
      discovery: { type: "object", required: ["agency", "fiscal_year"], properties: {
        agency: { type: "object", required: ["match", "accepted_labels", "requested_label", "status", "suggestions", "message"], properties: {
          match: { const: "exact_label" },
          status: { enum: ["not_requested", "recognized", "unrecognized"] },
          accepted_labels: { type: "array", uniqueItems: true, items: { type: "string" } },
          requested_label: { type: ["string", "null"] },
          suggestions: { type: "array", maxItems: 5, items: { type: "string" } },
          message: { type: ["string", "null"] },
        } },
        fiscal_year: { type: "object", required: ["field", "definition", "accepted_values", "requested_value", "period_start", "period_end"], properties: {
          field: { const: "registration_fiscal_year" }, definition: { type: "string" },
          accepted_values: { type: "array", uniqueItems: true, items: { type: "integer" } },
          requested_value: { type: ["integer", "null"] },
          period_start: { type: ["string", "null"] }, period_end: { type: ["string", "null"] },
      } },
    } },
    } },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});

const LAND_PROJECT_GET_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "project", "error"],
  properties: {
    capability_reference: { type: "string", const: LAND_PROJECT_GET_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    project: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const LAND_PROJECTS_BROWSE_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "results", "total_matches", "pagination", "coverage", "freshness", "error"],
  properties: {
    capability_reference: { type: "string", const: LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["complete", "empty", "unavailable"] },
    results: { type: ["array", "null"], maxItems: LAND_PROJECTS_BROWSE_LIMITS.maximum, items: { type: "object" } },
    total_matches: { type: ["integer", "null"], minimum: 0 },
    pagination: { type: ["object", "null"] },
    coverage: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});
const LAND_DECISION_PATH_GET_OUTPUT_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["capability_reference", "availability", "project_id", "decision_path", "error"],
  properties: {
    capability_reference: { type: "string", const: LAND_DECISION_PATH_GET_CAPABILITY_REFERENCE },
    availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
    project_id: { type: ["string", "null"] },
    decision_path: { type: ["object", "null"] },
    freshness: { type: ["object", "null"] },
    error: { type: ["string", "null"] },
  },
});

const SUBSCRIBABLE_LENSES = ["money", "people", "land", "property", "rules", "meetings"];

const MCP_REGISTERED_AND_PILOT_TOOLS = [
  {
    name: "search_federated",
    description: "Search the registered public CityScroll lenses in one bounded result set. Optional scope selects only allowlisted registered lenses. Preserves per-lens coverage, source observations, exact object routes, and federated ranking; it does not expose a raw store or arbitrary query language.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: FEDERATED_SEARCH_LIMITS.queryMaximumLength, description: "Resident search terms, up to 240 characters." },
        limit: { type: "integer", minimum: 1, maximum: FEDERATED_SEARCH_LIMITS.maximumResults, default: FEDERATED_SEARCH_LIMITS.defaultResults, description: "Most results to return; a page may hold fewer." },
        cursor: { type: "string", maxLength: 32, description: "pagination.next_cursor from the previous page; repeat the same query and scope." },
        scope: {
          description: "Closed allowlist of registered federation lenses. Omit to search every registered lens.",
          anyOf: [
            { type: "string", enum: [...FEDERATED_SEARCH_LENS_IDS] },
            { type: "array", minItems: 1, items: { type: "string", enum: [...FEDERATED_SEARCH_LENS_IDS] } },
            {
              type: "object", additionalProperties: false,
              required: ["lenses"],
              properties: {
                schema: { type: "string", const: FEDERATED_SEARCH_SCOPE_SCHEMA },
                lenses: {
                  type: "array", minItems: 1,
                  items: { type: "string", enum: [...FEDERATED_SEARCH_LENS_IDS] },
                },
              },
            },
          ],
        },
      },
      required: ["query"],
    },
    outputSchema: FEDERATED_SEARCH_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "search_notices",
    description: "Search, list or count NYC City Record notices (the daily-refreshed mirror). Every answer states the exact number of notices matching the filters, whatever the page size, and the first and last publication dates searched. To list awards or solicitations, filter by notice type, not by a query word. Ask for counts to get totals by month, agency or type instead of rows. Keyword terms are OR-matched; add structured filters to narrow. A page holds as many rows as fit in one response; repeat the same filters with the returned cursor for the rest. Rows carry a short snippet; get_notice returns the full text and attachments. Amounts are validity-filtered (data-entry errors excluded); rolling placeholder deadlines are labeled, never shown as dates.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", description: "Keyword terms, space-separated (e.g. 'affordable housing')." },
        section: { type: "string", description: "Exact section, e.g. 'Procurement', 'Public Hearings and Meetings', 'Agency Rules'." },
        agency: { type: "string", description: "Agency name substring." },
        notice_type: { type: "string", description: `Exact notice type: ${NOTICE_SEARCH_TYPES.map((type) => `'${type}'`).join(", ")}.` },
        category: { type: "string", description: "Exact category, e.g. 'Goods', 'Human Services/Client Services', 'Construction/Construction Services'." },
        published_from: { type: "string", format: "date", description: "First publication date to include, YYYY-MM-DD." },
        published_to: { type: "string", format: "date", description: "Last publication date to include, YYYY-MM-DD." },
        min_amount: { type: "number", description: "Minimum contract amount in dollars (Award notices only carry amounts)." },
        max_amount: { type: "number", description: "Maximum contract amount in dollars." },
        open_only: { type: "boolean", description: "Only notices whose due date hasn't passed." },
        exclude_rolling: { type: "boolean", description: "Drop pre-qualified-list placeholders (year-2090 'deadlines')." },
        count_by: { type: "string", enum: [...NOTICE_SEARCH_COUNT_GROUPS], description: "Return counts by month, agency or type, with the total, and no rows." },
        limit: { type: "integer", minimum: NOTICE_SEARCH_LIMITS.minimum, maximum: NOTICE_SEARCH_LIMITS.maximum, default: MCP_NOTICE_SEARCH_DEFAULT_LIMIT, description: "Most rows to return; a page may hold fewer." },
        cursor: { type: "string", maxLength: 32, description: "pagination.next_cursor from the previous page; repeat the same filters." },
      },
    },
    outputSchema: NOTICE_SEARCH_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_notice",
    description: "Get one public City Record notice by its exact RequestID. The result preserves retrieval freshness and, when available, includes citation-ready publisher and record links; missing and unavailable reads remain explicit.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        request_id: { type: "string", minLength: 1, maxLength: NOTICE_GET_LIMITS.requestIdMaximumLength },
      },
      required: ["request_id"],
    },
    outputSchema: NOTICE_GET_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_entity_dossier",
    description: "Get the bounded public dossier for one exact canonical CityScroll entity. Preserves attributed disagreements, availability, provenance, and public redaction. A vendor dossier also carries payments: the money the City paid it by fiscal year and agency, which is not contract value, with related payees listed separately. To start from a company name, use get_vendor_payments.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        entity_id: {
          type: "string",
          minLength: 1,
          maxLength: ENTITY_DOSSIER_LIMITS.entityIdMaximumLength,
          description: "Exact canonical CityScroll entity identifier.",
        },
      },
      required: ["entity_id"],
    },
    outputSchema: ENTITY_DOSSIER_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_entity_relationships",
    description: "Traverse bounded, evidence-bearing public relationships from one exact canonical CityScroll entity. Only the closed node and edge vocabularies are returned. Published agency graphs give person-leader nodes available_detail: separate dossier availability, an exact leadership read path when available, observation date, confidence, and source limitation.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        entity_id: {
          type: "string",
          minLength: 1,
          maxLength: ENTITY_RELATIONSHIPS_LIMITS.entityIdMaximumLength,
          description: "Exact canonical CityScroll entity identifier.",
        },
        depth: {
          type: "integer",
          minimum: 1,
          maximum: ENTITY_RELATIONSHIPS_LIMITS.maximumDepth,
          default: ENTITY_RELATIONSHIPS_LIMITS.defaultDepth,
        },
        fan_out: {
          type: "integer",
          minimum: 1,
          maximum: ENTITY_RELATIONSHIPS_LIMITS.maximumFanOut,
          default: ENTITY_RELATIONSHIPS_LIMITS.defaultFanOut,
        },
        node_types: {
          type: "array",
          maxItems: ENTITY_RELATIONSHIPS_NODE_TYPES.length,
          uniqueItems: true,
          items: { type: "string", enum: ENTITY_RELATIONSHIPS_NODE_TYPES },
        },
        edge_types: {
          type: "array",
          maxItems: ENTITY_RELATIONSHIPS_EDGE_TYPES.length,
          uniqueItems: true,
          items: { type: "string", enum: ENTITY_RELATIONSHIPS_EDGE_TYPES },
        },
      },
      required: ["entity_id"],
    },
    outputSchema: ENTITY_RELATIONSHIPS_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_contract",
    description: "Get one public contract by its exact ID. Uses the same Contracts record as CityScroll. Includes source links, coverage, freshness, amount validity, and lifecycle facts when available.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        procurement_id: {
          type: "string",
          minLength: 1,
          maxLength: CONTRACT_GET_LIMITS.procurementIdMaximumLength,
          description: "Exact canonical procurement_id, including its procurement: prefix.",
        },
      },
      required: ["procurement_id"],
    },
    outputSchema: CONTRACT_GET_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_contracts",
    description: "List public Contracts records with bounded filters and pages. Results keep exact contract IDs separate, including records that share a PIN. Use population=registered with the analysis continuation arguments for exact analytical groups: this returns registration id, procurement_id and href, including registrations with no detail record.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        population: { type: "string", enum: ["registered"], description: "Exact registered-contract population; agency and vendor use case-sensitive analytical labels in this mode." },
        fiscal_year: { type: "integer", minimum: 1900, maximum: 2200 },
        amount_band: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength },
        retroactive: { type: "boolean" },
        city_record_match: { type: "string", enum: ["exact", "none", "cannot_evaluate_missing_pin"] },
        group_by: { type: "string", enum: CONTRACTS_ANALYSIS_GROUPS },
        group_label: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength, description: "Exact analytical group label, including Unknown / not published; requires group_by." },
        query: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength, description: "Case-insensitive terms matched against the existing Contracts browse fields." },
        agency: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength, description: "Case-insensitive agency substring." },
        vendor: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength, description: "Case-insensitive vendor substring." },
        stage: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength, description: "Exact lifecycle stage." },
        source_system: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.filterMaximumLength, description: "Exact source-system value." },
        min_amount: { type: "number", description: "Inclusive valid public amount floor." },
        max_amount: { type: "number", description: "Inclusive valid public amount ceiling." },
        limit: { type: "integer", minimum: CONTRACTS_BROWSE_LIMITS.minimum, maximum: CONTRACTS_BROWSE_LIMITS.maximum, default: CONTRACTS_BROWSE_LIMITS.default },
        cursor: { type: "string", maxLength: CONTRACTS_BROWSE_LIMITS.cursorMaximumLength, description: "Opaque cursor returned by the previous page." },
      },
    },
    outputSchema: CONTRACTS_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_bid_openings",
    description: "Look up who bid on a City solicitation and what each bidder asked, from the bid sheets DOT, DEP and DCAS publish. Give number for one contract number, PIN or e-PIN, with or without punctuation; company for the openings a company bid on, with its record: openings, how many it was lowest on, and how many rest on a sheet read only in part; agency and opened_from/opened_to to narrow either. Each opening lists every bidder with the amount and rank as printed, the engineer's estimate where the sheet prints one, and a link to the agency's own file. A company's record also has rivals: the companies it bid against, with the openings both bid on and, of the contracts compared, how many each was lowest on and how many a third bidder was; rivals.all_pairs_url is the whole published table, and rivals is null when that table could not be read. A bid opening comes before a contract, so it can be here when browse_contracts has nothing. The lowest bid is not an award. An amount that was not read is null.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        number: { type: "string", maxLength: BID_OPENINGS_BROWSE_LIMITS.filterMaximumLength, description: "Contract number, PIN or e-PIN, for example C547B or 82626B0055." },
        company: { type: "string", maxLength: BID_OPENINGS_BROWSE_LIMITS.filterMaximumLength, description: "Company name or the start of it, for example Welsbach Electric." },
        agency: { type: "string", enum: [...BID_OPENINGS_AGENCIES] },
        opened_from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "First opening date. A sheet without an opening date is placed by the day bids were due." },
        opened_to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last opening date." },
        limit: { type: "integer", minimum: BID_OPENINGS_BROWSE_LIMITS.minimum, maximum: BID_OPENINGS_BROWSE_LIMITS.maximum, default: BID_OPENINGS_BROWSE_LIMITS.default },
        cursor: { type: "string", maxLength: BID_OPENINGS_BROWSE_LIMITS.cursorMaximumLength, description: "Opaque cursor returned by the previous page; repeat the same filters." },
      },
    },
    outputSchema: BID_OPENINGS_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_contracts_ending",
    description: "List registered City contracts by their registered end date: which end in the next 1 to 12 months, at which agency, in which industry, and which vendor holds each. Give months (default 3), and agency or industry by slug or whole printed name to narrow the list. A name that is not listed is refused, with the slugs that are. Each contract has its end date, vendor, title, contract amount, contract id, whether it was registered as a renewal, and how many registered contracts the vendor has with that agency. The rows come from PASSPort Public, which lists contracts from about late 2020 on. An end date is not a bid opportunity, and it does not say whether the City will renew, extend or bid the work again. An amount that is not in the file is null. For the next page, repeat the request with next_offset as offset.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        months: { type: "integer", minimum: CONTRACTS_ENDING_BROWSE_LIMITS.monthsMinimum, maximum: CONTRACTS_ENDING_BROWSE_LIMITS.monthsMaximum, default: CONTRACTS_ENDING_BROWSE_LIMITS.monthsDefault, description: "Contracts that end within this many months of the day of the list." },
        agency: { type: "string", minLength: 1, maxLength: CONTRACTS_ENDING_BROWSE_LIMITS.filterMaximumLength, description: "Slug, for example department-of-parks-and-recreation, or the whole name as printed." },
        industry: { type: "string", minLength: 1, maxLength: CONTRACTS_ENDING_BROWSE_LIMITS.filterMaximumLength, description: "Slug, for example construction, or the whole name as printed." },
        limit: { type: "integer", minimum: CONTRACTS_ENDING_BROWSE_LIMITS.minimum, maximum: CONTRACTS_ENDING_BROWSE_LIMITS.maximum, default: CONTRACTS_ENDING_BROWSE_LIMITS.default },
        offset: { type: "integer", minimum: 0, maximum: CONTRACTS_ENDING_BROWSE_LIMITS.offsetMaximum, default: 0, description: "next_offset from the previous page; repeat the same filters." },
      },
    },
    outputSchema: CONTRACTS_ENDING_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "analyze_contracts",
    description: "Rank groups by agency, vendor, fiscal year, or amount band. Uses the registered-contract population. Reports registered value or contract count, a scope denominator, and coverage. Each group gives contract_count, contract_sample (default 10, maximum 50; id, procurement_id, canonical href), and an exact browse_contracts continuation. Null procurement_id/href means no individual detail record is published. Groups are paginated in filters.pagination to keep research responses below 64 KiB; repeat the same filters with next_cursor. Does not report payments or spending: get_vendor_payments does, for one company. Omit agency to discover filters.discovery.agency.accepted_labels; retry an unrecognized label using a suggested exact label. fiscal_year is derived from registration date, July 1 through June 30.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        sample_limit: { type: "integer", minimum: 1, maximum: CONTRACTS_ANALYSIS_LIMITS.maximumSample, default: CONTRACTS_ANALYSIS_LIMITS.defaultSample },
        cursor: { type: "string", maxLength: 32, pattern: "^groups:[0-9]+$", description: "filters.pagination.next_cursor; repeat all other arguments unchanged." },
        group_by: { type: "string", enum: CONTRACTS_ANALYSIS_GROUPS, default: "agency", description: "Grouping dimension." },
        measure: { type: "string", enum: CONTRACTS_ANALYSIS_MEASURES, default: "current", description: "current or original registered contract value, or unique contract count." },
        agency: { type: "string", maxLength: CONTRACTS_ANALYSIS_LIMITS.filterMaximumLength, description: "Exact case-sensitive label from filters.discovery.agency.accepted_labels; omit agency to discover the set." },
        vendor: { type: "string", maxLength: CONTRACTS_ANALYSIS_LIMITS.filterMaximumLength },
        fiscal_year: { type: "integer", description: "NYC registration fiscal year, July 1 of the preceding year through June 30, derived from registration date." },
        amount_band: { type: "string", maxLength: CONTRACTS_ANALYSIS_LIMITS.filterMaximumLength },
        min_amount: { type: "number" },
        max_amount: { type: "number" },
        retroactive: { type: "boolean" },
        city_record_match: { type: "string", enum: ["exact", "none", "cannot_evaluate_missing_pin"] },
        limit: { type: "integer", minimum: CONTRACTS_ANALYSIS_LIMITS.minimumGroups, maximum: CONTRACTS_ANALYSIS_LIMITS.maximumGroups, default: CONTRACTS_ANALYSIS_LIMITS.defaultGroups },
      },
    },
    outputSchema: CONTRACTS_ANALYSIS_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_vendor_payments",
    description: "How much did the City pay this company? Give a company name in any spelling and get the money New York City paid it: the total for the latest finished fiscal year, each fiscal year held, the split by agency, the number of payments, the date read, and related payees such as joint ventures listed separately with their own totals. Figures are money paid, added up from every Checkbook NYC payment to the company as main contractor. They are not contract value: for that use browse_contracts or analyze_contracts. If several payees match the name, it lists them with their totals and adds nothing up.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        company: {
          type: "string", minLength: 1, maxLength: VENDOR_PAYMENTS_LIMITS.companyMaximumLength,
          description: "Company name, for example AECOM USA Inc. Capitals, spacing and punctuation do not matter. A vendor id from browse_organizations also works.",
        },
      },
      required: ["company"],
    },
    outputSchema: VENDOR_PAYMENTS_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_vendor_contract_record",
    description: "What is this company's contract record with the City? Give a company name in any spelling. You get the printed spellings, the first and last fiscal year, how many distinct contracts, and the contracts and current registered dollars by stratum and document code, by agency, by award method, and by fiscal year. Amounts of different strata are not added. You also get contracts whose current amount is above the original, registration timing (more than 30, 90 and 365 days after the start date, and after the end date), a separate subcontractor block when the company is named on one, and one page of the contract list. A registered amount is a ceiling, not money the City paid. A spelling is not an identity. If several vendors match, it lists them and adds nothing up.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        company: {
          type: "string", minLength: 1, maxLength: VENDOR_CONTRACT_RECORD_LIMITS.companyMaximumLength,
          description: "Company name, for example North Pier Builders Inc. Capitals, spacing and punctuation do not matter. A vendor id from browse_organizations also works.",
        },
        contract_offset: { type: "integer", minimum: 0, description: "Where the contract list page starts. Use next_offset from the previous answer." },
        contract_limit: { type: "integer", minimum: 1, maximum: VENDOR_CONTRACT_RECORD_LIMITS.maximumContracts, default: VENDOR_CONTRACT_RECORD_LIMITS.defaultContracts, description: "How many contracts to return." },
      },
      required: ["company"],
    },
    outputSchema: VENDOR_CONTRACT_RECORD_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_mta_contracts",
    description: "What contracts has the MTA (subways, buses, commuter railroads, bridges and tunnels) had with this company, or for this kind of work, since 2018, and what has it spent? Give a company name, words from the description, both, or a contract number. A company returns what the MTA reported spending with it in each year, and its contracts. A contract number returns each year's contract amount, spending, spending to date, bids received and how it was awarded. The State damaged or left out the contract number on most rows, so those are yearly records, counted apart from contracts. Past awards only, not open bids. Contract amounts repeat each year, so do not add them.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        company: { type: "string", minLength: 1, maxLength: MTA_CONTRACTS_LIMITS.textMaximumLength, description: "Company name, or words from it. Spellings are not merged, so a short name finds more." },
        words: { type: "string", minLength: 1, maxLength: MTA_CONTRACTS_LIMITS.textMaximumLength, description: "Words from the description of the work, for example escalator or bus tires." },
        contract: { type: "string", minLength: 1, maxLength: MTA_CONTRACTS_LIMITS.textMaximumLength, description: "A contract number, for example S48004-2, or the id of a yearly record. Use it on its own." },
      },
    },
    outputSchema: MTA_CONTRACTS_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_capital_project",
    description: "What is the budget of this City construction or capital project, how has it changed, and when is it due to finish? Give a budget number (FMS id, for example RED-366), a project id, or words from the name, for example Arthur Kill Road. You get every total budget and completion date New York City has reported for the project since May 2023, the change from the first report to the latest, the peak, the other budgets of the same project, the date read, and the source. A name that fits several projects returns each one with its own budget history. Budgets are what the City plans to spend, not payments or contract value. This reads one project at a time. To count across all projects, for example how many budgets grew or how many completion dates moved later, call get_procurement_oversight with indicator capital_project_overruns.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        project: {
          type: "string", minLength: 1, maxLength: CAPITAL_PROJECT_LIMITS.projectMaximumLength,
          description: "Budget number (FMS id), project id, or words from the project's name. Road and Rd, Avenue and Ave count as the same word.",
        },
      },
      required: ["project"],
    },
    outputSchema: CAPITAL_PROJECT_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_procurement_oversight",
    description: "Read twenty-eight procurement oversight indicators, each measured over a whole published population: purchase orders clustered at the $20,000 and $35,000 micropurchase ceilings against the PON control; sub-vendor reporting gaps, paid-to-date discrepancies and pass-through concentration; multi-year renewal chains, published as a lower bound with the renewals that could not be linked; capital project budget growth, schedule slippage and stale reporting periods; City vendor names on five exclusion and debarment registers, counted by tier and always as candidates; Comptroller audit recommendations left unresolved, disagreed with or not addressed; City Record notices with short, expired or far-off due dates and notices that state a special-case reason or a non-competitive method; solicitation addenda, postponements and question sheets, with M/WBE goal tables and the printed sums in them that do not add up; bid openings at DOT, DEP and DCAS, with single-bidder rates and how bidders were told apart; owners of record for lots the City leases or does not own, and owners that share a deed mailing address; City vendor names on corporate registers and Doing Business filings, with pairs of vendors that publish a value in common; contracts registered after the printed start date or after the printed end date, with ordinary contracts counted beside master agreements, Council discretionary awards, public utilities and other structural controls, plus a June registration surge; the share of contracts awarded by sole source, emergency or negotiated acquisition beside sealed competition, by fiscal year; how concentrated contract value is among vendors in each agency's markets, and how often vendors return; lobbying clients whose name matches a vendor the lobbied agency gave an award, always by match status; and government grants as a share of nonprofit vendors' revenue; growth in registered maximum amounts, kept apart for standard contracts, master-agreement pools and their child orders; days from registration to the first payment for initial contracts in one fiscal year, grouped by M/WBE category and nonprofit status; City Record solicitations at least 180 days past due with no award notice, cancellation or registered contract, counted apart for entities under other procurement law; procurement plan rows matched to a solicitation or award by the planned method, a different method, or not at all; payments more than 180 days after a recorded end date; large increases in registered value, at least a doubling from $100,000 or a rise of $5,000,000; awards from prequalified lists by agency and industry, with no vendor named; technology and consulting contracts, which can overlap, with repeat consulting counted as agency and vendor pairs and no vendor named; the printed length of emergency contracts; the share of positive payment dollars in a printed M/WBE category; payment dollars by month; and spending lines tied to capital projects or carrying broad expense labels. Omit indicator for headlines; name one for its detail. Headlines come twelve at a time: coverage.not_returned names the findings left out. Follow coverage.next_offset for the next page. Each finding names its public page, to link or cite. Counts are whole numbers; dollar amounts are exact decimal strings. Indicators describe population patterns and carry the source's scope note. A count of matched records always states its status: accepted, candidate, contradicted or homonym. Names appear as the source prints them. Use agency to find one printed name or known agency id across notice deadlines, contract registration, award methods and market concentration. Each spelling has its own row. For one of those four findings, use indicator with agency_rows to page its full agency table. No tax number is returned.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        indicator: { type: "string", enum: [...PROCUREMENT_OVERSIGHT_INDICATORS], description: "One indicator id, returned with its detail. Omit for headline figures, twelve indicators at a time." },
        agency: { type: "string", minLength: 1, maxLength: PROCUREMENT_OVERSIGHT_LIMITS.agencyMaximumLength, description: "Whole printed name or known agency id. Case and surrounding space are ignored. Use agency:id:<id> to specify an id that also matches a printed name. Use without the other filters." },
        agency_rows: { type: "boolean", description: `Page the agency table for one of: ${PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS.join(", ")}.` },
        offset: { type: "integer", minimum: 0, default: 0, description: "Where headline figures or an agency table page starts. For headlines, use 0 through 23. For either page, use coverage.next_offset to continue." },
        limit: { type: "integer", minimum: 1, maximum: PROCUREMENT_OVERSIGHT_LIMITS.maximumAgencyRowsPerPage, description: "Rows per agency table page, default 50." },
      },
    },
    outputSchema: PROCUREMENT_OVERSIGHT_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "list_leads",
    description: "List the leads: counts of New York City public records that disagree with each other or with a rule, such as a notice that gives one date and a payment file another. A lead is a reason to look and not a finding about any person, vendor, owner or agency. Each lead gives its count, out_of (the whole the count is part of), its labels where rows rest on a name match, what the count does not show, what it usually turns out to be, the sources with the day each was read, and its address. Narrow with cross, two kinds of record read together (for example Notices,Contracts), and mismatch, the kind of disagreement. crossings counts the leads on each pair of record kinds. For the next page, repeat the request with next_offset as offset. Use get_lead for one lead in full and get_case for the records behind it.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        cross: { type: "string", minLength: 1, maxLength: LEADS_LIMITS.filterMaximumLength, description: `Two record kinds separated by a comma, in either order, from: ${LEAD_RECORD_KINDS.join("; ")}.` },
        mismatch: { type: "string", minLength: 1, maxLength: LEADS_LIMITS.filterMaximumLength, description: `One of: ${LEAD_MISMATCH_KINDS.join("; ")}.` },
        limit: { type: "integer", minimum: LEADS_LIMITS.minimum, maximum: LEADS_LIMITS.maximum, default: LEADS_LIMITS.default },
        offset: { type: "integer", minimum: 0, maximum: LEADS_LIMITS.offsetMaximum, default: 0, description: "next_offset from the previous page; repeat the same filters." },
      },
    },
    outputSchema: LEADS_LIST_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_lead",
    description: "Read one lead in full, by its slug from list_leads. A lead is a reason to look and not a finding about any person, vendor, owner or agency. The answer gives the count, out_of (the whole the count is part of) and the parts that add up to it, the labels where rows rest on a name match, the rule when one applies, what it usually turns out to be, what the count does not show, what would settle it, the sources with the day each was read, and the lead's address. Every number is the published one.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { slug: { type: "string", minLength: 1, maxLength: LEADS_LIMITS.slugMaximumLength, description: "The last part of the lead's address, for example short-deadlines." } },
      required: ["slug"],
    },
    outputSchema: LEAD_GET_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_case",
    description: "Read the public records behind a lead. A lead is a reason to look and not a finding about any person, vendor, owner or agency, and a case is one record, or two records side by side, that the lead counted. Give lead (a slug from list_leads) for a page of its cases, newest first, each with its label, or give id for one case in full: what each record says, the fields that differ, the dates in order, and each record's own address. Every answer repeats the lead's out_of, its labels, what it does not show and its address. A case is labelled accepted or candidate; a contradicted or shared-name row is counted in the lead and never returned. A lead with no published cases answers available false with the reason, and cases is null rather than an empty list.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: LEADS_LIMITS.caseIdMaximumLength, description: "A case id from a page of cases, for example crol-20261204022. Use without lead." },
        lead: { type: "string", minLength: 1, maxLength: LEADS_LIMITS.slugMaximumLength, description: "A lead's slug, for a page of its cases. Use without id." },
        page: { type: "integer", minimum: 1, maximum: LEADS_LIMITS.casePageMaximum, default: 1, description: "With lead: next_page from the previous page." },
      },
    },
    outputSchema: LEAD_CASES_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_person_or_organization",
    description: "Get one exact typed person or organization row from the published People and organizations read model. Display names never create identity; relation states and source fields are preserved.",
    inputSchema: { type: "object", additionalProperties: false, properties: { entity_id: { type: "string", minLength: 1, maxLength: PEOPLE_GET_LIMITS.entityIdMaximumLength, description: "Exact row id such as official:... or agency:id:..." } }, required: ["entity_id"] },
    outputSchema: PEOPLE_GET_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_organizations",
    description: "Browse the bounded typed People and organizations snapshot with exact row-kind and token filters. Results retain published, empty, or unknown relation states and read-model freshness. Vendor rows cover every company the City has paid in the fiscal years held or that is named on a contract record. Payments on a row are money the City paid, not contract value. The number of contract records is a count, not dollars.",
    inputSchema: { type: "object", additionalProperties: false, properties: { query: { type: "string", maxLength: ORGANIZATIONS_BROWSE_LIMITS.queryMaximumLength }, kind: { type: "string", enum: [...PEOPLE_ORGANIZATION_ROW_KINDS] }, limit: { type: "integer", minimum: 1, maximum: ORGANIZATIONS_BROWSE_LIMITS.maximum, default: ORGANIZATIONS_BROWSE_LIMITS.default }, cursor: { type: "string", maxLength: ORGANIZATIONS_BROWSE_LIMITS.cursorMaximumLength } } },
    outputSchema: ORGANIZATIONS_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_meeting",
    description: "Get one exact source-qualified meeting from the shared CityScroll meeting read model. Preserves source receipt, coverage, freshness, and attached meeting documents. source_presence, source_observation, minutes, and city_record_join are independent states; no notice join does not mean no source meeting.",
    inputSchema: { type: "object", additionalProperties: false, properties: { meeting_id: { type: "string", minLength: 1, maxLength: MEETING_GET_LIMITS.meetingIdMaximumLength, description: "Exact canonical meeting id, including its meeting: prefix." } }, required: ["meeting_id"] },
    outputSchema: {
      type: "object", additionalProperties: false,
      required: ["capability_reference", "availability", "meeting", "source", "coverage", "freshness", "error"],
      properties: {
        capability_reference: { type: "string", const: MEETING_GET_CAPABILITY_REFERENCE },
        availability: { type: "string", enum: ["available", "not_yet_public", "unavailable"] },
        meeting: { type: ["object", "null"], properties: {
          source_presence: { type: "object", required: ["status", "publisher_identifier"], properties: { status: { const: "present" }, publisher_identifier: { type: ["string", "null"] } } },
          source_observation: { type: "object", required: ["observed_at", "observed_on"], properties: { observed_at: { type: ["string", "null"] }, observed_on: { type: ["string", "null"] } } },
          minutes: { type: "object", required: ["status", "checked_at"], properties: { status: { type: "string", description: "Publisher minutes freshness status, or unknown when not supplied." }, checked_at: { type: ["string", "null"] } } },
          city_record_join: { type: "object", required: ["status", "reason", "scope"], properties: { status: { enum: ["source_record", "matched", "none", "unknown"] }, reason: { type: ["string", "null"] }, scope: { type: "string" } } },
        } },
        source: { type: ["object", "null"] },
        coverage: { type: ["object", "null"] },
        freshness: { type: ["object", "null"] },
        error: { type: ["string", "null"] },
      },
    },
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_meetings",
    description: "Browse the typed shared meeting read model with bounded dates, resident-time availability, attendance and source filters. Returns structured rows, applied filters, stable pages, per-source coverage, freshness, and explicit unknown-start exclusions.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Inclusive meeting date lower bound." },
        date_from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Alias for from." },
        to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Inclusive meeting date upper bound." },
        date_to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Alias for to." },
        availability: { type: "object", description: "Canonical local civil-time window union; invalid zones or windows are rejected." },
        attendance_modes: { type: "array", items: { type: "string", enum: ["in_person", "remote", "watch_only", "hybrid", "not_stated"] }, uniqueItems: true },
        attendance: { type: "array", items: { type: "string", enum: ["in_person", "remote", "watch_only", "hybrid", "not_stated"] }, uniqueItems: true, description: "Alias for attendance_modes." },
        activity: { type: "string", enum: [...MEETINGS_BROWSE_ACTIVITY] },
        speaking_rights: { type: "string", enum: [...MEETINGS_BROWSE_SPEAKING_RIGHTS] },
        observer_access: { type: "string", enum: [...MEETINGS_BROWSE_OBSERVER_ACCESS] },
        source_contract_id: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        source_system: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        institution: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        body: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        agency: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        community_board: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        geography: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        place_scope: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength, description: "Alias for geography." },
        query: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        text_query: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength, description: "Alias for query." },
        status: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.filterMaximumLength },
        limit: { type: "integer", minimum: MEETINGS_BROWSE_LIMITS.minimum, maximum: MEETINGS_BROWSE_LIMITS.maximum, default: MEETINGS_BROWSE_LIMITS.default },
        cursor: { type: "string", maxLength: MEETINGS_BROWSE_LIMITS.cursorMaximumLength, description: "Opaque cursor returned by the previous page; repeat the same filters." },
      },
    },
    outputSchema: MEETINGS_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_rules",
    description: "Browse agency rulemaking notices from the committed Rules read model, newest first. Titles are returned readable with the publisher's raw_title retained; each notice carries a rulemaking stage (proposal, public_process, adoption, effective, other), stage counts describe the selection, reviewed related-language matches are returned for a keyword they cover, and results are paged by an opaque cursor.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: RULES_BROWSE_LIMITS.filterMaximumLength, description: "Keywords that must all appear in the notice title, agency, or City Record request id." },
        agency: { type: "string", maxLength: RULES_BROWSE_LIMITS.filterMaximumLength, description: "Exact agency name as listed in the agencies facet." },
        stage: { type: "string", enum: [...RULES_BROWSE_STAGES] },
        limit: { type: "integer", minimum: RULES_BROWSE_LIMITS.minimum, maximum: RULES_BROWSE_LIMITS.maximum, default: RULES_BROWSE_LIMITS.default },
        cursor: { type: "string", maxLength: RULES_BROWSE_LIMITS.cursorMaximumLength, description: "Opaque cursor returned by the previous page; repeat the same filters." },
      },
    },
    outputSchema: RULES_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_exams",
    description: "Browse civil-service exams from the committed staffing-exams read model: one status per exam, one pay line built from the published fee and salary, the application window, and the date DCAS's open-exam schedule was last checked, flagged when stale. Exam dates are never supplied when DCAS did not publish them.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: EXAMS_BROWSE_LIMITS.filterMaximumLength, description: "Keywords that must all appear in the exam title or number." },
        status: { type: "string", enum: [...EXAMS_BROWSE_STATUS_FILTERS], default: "current", description: "current is open plus upcoming." },
        eligibility: { type: "string", enum: [...EXAMS_BROWSE_ELIGIBILITY] },
        interest: { type: "string", maxLength: EXAMS_BROWSE_LIMITS.filterMaximumLength, description: "Job area id as listed in the interests facet, for example public-safety." },
        as_of: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Civil day the status is read on; defaults to the day the schedule was last read." },
        limit: { type: "integer", minimum: EXAMS_BROWSE_LIMITS.minimum, maximum: EXAMS_BROWSE_LIMITS.maximum, default: EXAMS_BROWSE_LIMITS.default },
        cursor: { type: "string", maxLength: EXAMS_BROWSE_LIMITS.cursorMaximumLength, description: "Opaque cursor returned by the previous page; repeat the same filters." },
      },
    },
    outputSchema: EXAMS_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_land_project",
    description: "Get one exact Land (ZAP) project by its ZAP project id. Includes its deep link, status, geography, applicant, review procedure, exact actions and ids, environmental facts, milestones, outcomes, sources, and any conflicts, when known.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        project_id: { type: "string", minLength: 1, maxLength: LAND_PROJECT_GET_LIMITS.projectIdMaximumLength, description: "Exact publisher ZAP project id, e.g. 2024Q0356." },
      },
      required: ["project_id"],
    },
    outputSchema: LAND_PROJECT_GET_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "browse_land_projects",
    description: "List public Land (ZAP) projects using the same filters as the Land page: review procedure, action type, stage, effect, and geography. Reads the full warehouse, not just active projects, so completed and past projects stay reachable too.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        status: { type: "string", maxLength: LAND_PROJECTS_BROWSE_LIMITS.filterMaximumLength, description: "Exact publisher public/project status, e.g. 'public:Noticed' or 'project:Active'. Omit for every status — never active-only." },
        query: { type: "string", maxLength: LAND_PROJECTS_BROWSE_LIMITS.filterMaximumLength, description: "Case-insensitive terms matched against the existing Land browse row text." },
        procedure: { type: "string", enum: [...LAND_PROCEDURE_FILTER_VALUES], description: "Resident review-procedure facet." },
        family: { type: "string", enum: [...LAND_FAMILY_FILTER_VALUES], description: "Resident closed action-family facet." },
        stage: { type: "string", enum: [...LAND_STAGE_FILTER_VALUES], description: "Resident review-stage facet." },
        regulatory_effect: { type: "string", enum: [...LAND_REGULATORY_EFFECT_FILTER_VALUES], description: "Resident regulatory-effect facet." },
        borough: { type: "string", maxLength: LAND_PROJECTS_BROWSE_LIMITS.filterMaximumLength, description: "Exact borough name." },
        community_district: { type: "string", maxLength: LAND_PROJECTS_BROWSE_LIMITS.filterMaximumLength, description: "Borough-lettered community district substring, e.g. K02." },
        council_district: { type: "string", maxLength: LAND_PROJECTS_BROWSE_LIMITS.filterMaximumLength, description: "Council district number." },
        corpus: { type: "string", enum: [...LAND_PROJECTS_BROWSE_CORPUS], description: "'live' (default) reads the current committed complete warehouse. 'historical' reads the frozen four-project expedited-procedure regression corpus, for reproducible verification." },
        limit: { type: "integer", minimum: LAND_PROJECTS_BROWSE_LIMITS.minimum, maximum: LAND_PROJECTS_BROWSE_LIMITS.maximum, default: LAND_PROJECTS_BROWSE_LIMITS.default },
        cursor: { type: "string", maxLength: LAND_PROJECTS_BROWSE_LIMITS.cursorMaximumLength, description: "Opaque cursor returned by the previous page." },
      },
    },
    outputSchema: LAND_PROJECTS_BROWSE_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "get_land_decision_path",
    description: "Get the typed Land decision path for one exact project. Observed milestones and events remain separate from the reviewed normative procedure stages, actors, effects, and parallel review groups; absent and unknown stages stay explicit.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        project_id: { type: "string", minLength: 1, maxLength: LAND_DECISION_PATH_GET_LIMITS.projectIdMaximumLength, description: "Exact publisher ZAP project id, e.g. 2024Q0356." },
      },
      required: ["project_id"],
    },
    outputSchema: LAND_DECISION_PATH_GET_OUTPUT_SCHEMA,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  },
  {
    name: "preview_watch",
    description: "Preview what a standing watch would deliver, without subscribing. Lens: money (procurement), land (rezonings), property, rules, meetings, people. Pass a structured filter to keep alternatives, phrases, and exclusions; plain English remains optional.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        lens: { type: "string", enum: [...SUBSCRIBABLE_LENSES] },
        request: { type: "string", description: "Plain-English description, e.g. 'construction awards over $1M from Parks'." },
        filter: { type: "object", description: "Structured standing-watch filter. When present, the watch is admitted from this object and no plain-English parse is used." },
      },
      required: ["lens"],
    },
    annotations: MCP_OPEN_WORLD_READ_ANNOTATIONS,
  },
  {
    name: "create_watch",
    description: "Standing email watch creation is temporarily suspended for anonymous MCP callers while comparable signup protection is unavailable. Named machine-client profiles may call this tool only when explicitly granted. The compatibility name and input schema remain published; when granted, the watch starts immediately and its welcome email includes manage and unsubscribe links.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        email: { type: "string" },
        lens: { type: "string", enum: [...SUBSCRIBABLE_LENSES] },
        request: { type: "string", description: "Plain-English description of what to watch." },
        filter: { type: "object", description: "Structured standing-watch filter. When present, the watch is admitted from this object and no plain-English parse is used." },
        freq: { type: "string", enum: ["daily", "weekly"], description: "Digest frequency (default daily)." },
      },
      required: ["email", "lens"],
    },
    annotations: MCP_MUTATION_ANNOTATIONS,
  },
];

const MCP_REGISTERED_AND_PILOT_TOOL_BINDINGS = Object.freeze([
  Object.freeze({
    name: "search_federated",
    operationClass: "read",
    schemaReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
    capabilityReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
    adapterId: MCP_FEDERATED_SEARCH_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: FEDERATED_SEARCH_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({
    name: "search_notices",
    operationClass: "read",
    schemaReference: NOTICE_SEARCH_CAPABILITY_REFERENCE,
    capabilityReference: NOTICE_SEARCH_CAPABILITY_REFERENCE,
    adapterId: MCP_NOTICE_SEARCH_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: NOTICE_SEARCH_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({
    name: "get_notice",
    operationClass: "read",
    schemaReference: NOTICE_GET_CAPABILITY_REFERENCE,
    capabilityReference: NOTICE_GET_CAPABILITY_REFERENCE,
    adapterId: MCP_NOTICE_GET_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: NOTICE_GET_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({
    name: "get_entity_dossier",
    operationClass: "read",
    schemaReference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
    capabilityReference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
    adapterId: MCP_ENTITY_DOSSIER_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: ENTITY_DOSSIER_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({
    name: "get_entity_relationships",
    operationClass: "read",
    schemaReference: ENTITY_RELATIONSHIPS_CAPABILITY_REFERENCE,
    capabilityReference: ENTITY_RELATIONSHIPS_CAPABILITY_REFERENCE,
    adapterId: MCP_ENTITY_RELATIONSHIPS_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: ENTITY_RELATIONSHIPS_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({
    name: "get_contract",
    operationClass: "read",
    schemaReference: CONTRACT_GET_CAPABILITY_REFERENCE,
    capabilityReference: CONTRACT_GET_CAPABILITY_REFERENCE,
    adapterId: MCP_CONTRACT_GET_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: CONTRACT_GET_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({
    name: "browse_contracts",
    operationClass: "read",
    schemaReference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
    capabilityReference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
    adapterId: MCP_CONTRACTS_BROWSE_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: CONTRACTS_BROWSE_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({ name: "browse_bid_openings", operationClass: "read", schemaReference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE, capabilityReference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_BID_OPENINGS_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: BID_OPENINGS_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "browse_contracts_ending", operationClass: "read", schemaReference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE, capabilityReference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_CONTRACTS_ENDING_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: CONTRACTS_ENDING_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({
    name: "analyze_contracts",
    operationClass: "read",
    schemaReference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
    capabilityReference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
    adapterId: MCP_CONTRACTS_ANALYSIS_ADAPTER.id,
    authorityClass: "public_read",
    storeAccess: "provider-only",
    bounds: CONTRACTS_ANALYSIS_LIMITS,
    annotations: MCP_PUBLIC_READ_ANNOTATIONS,
  }),
  Object.freeze({ name: "get_vendor_payments", operationClass: "read", schemaReference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE, capabilityReference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE, adapterId: MCP_VENDOR_PAYMENTS_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: VENDOR_PAYMENTS_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_vendor_contract_record", operationClass: "read", schemaReference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE, capabilityReference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE, adapterId: MCP_VENDOR_CONTRACT_RECORD_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: VENDOR_CONTRACT_RECORD_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_mta_contracts", operationClass: "read", schemaReference: MTA_CONTRACTS_CAPABILITY_REFERENCE, capabilityReference: MTA_CONTRACTS_CAPABILITY_REFERENCE, adapterId: MCP_MTA_CONTRACTS_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: MTA_CONTRACTS_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_capital_project", operationClass: "read", schemaReference: CAPITAL_PROJECT_CAPABILITY_REFERENCE, capabilityReference: CAPITAL_PROJECT_CAPABILITY_REFERENCE, adapterId: MCP_CAPITAL_PROJECT_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: CAPITAL_PROJECT_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_procurement_oversight", operationClass: "read", schemaReference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE, capabilityReference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE, adapterId: MCP_PROCUREMENT_OVERSIGHT_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: PROCUREMENT_OVERSIGHT_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "list_leads", operationClass: "read", schemaReference: LEADS_LIST_CAPABILITY_REFERENCE, capabilityReference: LEADS_LIST_CAPABILITY_REFERENCE, adapterId: MCP_LEADS_LIST_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: LEADS_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_lead", operationClass: "read", schemaReference: LEAD_GET_CAPABILITY_REFERENCE, capabilityReference: LEAD_GET_CAPABILITY_REFERENCE, adapterId: MCP_LEAD_GET_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: LEADS_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_case", operationClass: "read", schemaReference: LEAD_CASES_CAPABILITY_REFERENCE, capabilityReference: LEAD_CASES_CAPABILITY_REFERENCE, adapterId: MCP_LEAD_CASES_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: LEADS_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_person_or_organization", operationClass: "read", schemaReference: PEOPLE_GET_CAPABILITY_REFERENCE, capabilityReference: PEOPLE_GET_CAPABILITY_REFERENCE, adapterId: MCP_PEOPLE_GET_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: PEOPLE_GET_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "browse_organizations", operationClass: "read", schemaReference: ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE, capabilityReference: ORGANIZATIONS_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_ORGANIZATIONS_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: ORGANIZATIONS_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_meeting", operationClass: "read", schemaReference: MEETING_GET_CAPABILITY_REFERENCE, capabilityReference: MEETING_GET_CAPABILITY_REFERENCE, adapterId: MCP_MEETING_GET_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: MEETING_GET_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "browse_meetings", operationClass: "read", schemaReference: MEETINGS_BROWSE_CAPABILITY_REFERENCE, capabilityReference: MEETINGS_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_MEETINGS_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: MEETINGS_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "browse_rules", operationClass: "read", schemaReference: RULES_BROWSE_CAPABILITY_REFERENCE, capabilityReference: RULES_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_RULES_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: RULES_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "browse_exams", operationClass: "read", schemaReference: EXAMS_BROWSE_CAPABILITY_REFERENCE, capabilityReference: EXAMS_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_EXAMS_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: EXAMS_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_land_project", operationClass: "read", schemaReference: LAND_PROJECT_GET_CAPABILITY_REFERENCE, capabilityReference: LAND_PROJECT_GET_CAPABILITY_REFERENCE, adapterId: MCP_LAND_PROJECT_GET_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: LAND_PROJECT_GET_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "browse_land_projects", operationClass: "read", schemaReference: LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE, capabilityReference: LAND_PROJECTS_BROWSE_CAPABILITY_REFERENCE, adapterId: MCP_LAND_PROJECTS_BROWSE_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: LAND_PROJECTS_BROWSE_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({ name: "get_land_decision_path", operationClass: "read", schemaReference: LAND_DECISION_PATH_GET_CAPABILITY_REFERENCE, capabilityReference: LAND_DECISION_PATH_GET_CAPABILITY_REFERENCE, adapterId: MCP_LAND_DECISION_PATH_GET_ADAPTER.id, authorityClass: "public_read", storeAccess: "provider-only", bounds: LAND_DECISION_PATH_GET_LIMITS, annotations: MCP_PUBLIC_READ_ANNOTATIONS }),
  Object.freeze({
    name: "preview_watch",
    operationClass: "read",
    schemaReference: "mcp.preview_watch.pilot@1",
    pilotException: "watch.preview is a scoped, metered composition without a registered capability",
  }),
  Object.freeze({
    name: "create_watch",
    operationClass: "mutation",
    schemaReference: "mcp.create_watch.pilot@1",
    pilotException: "watch.create is a scoped, metered mutation without a registered capability",
  }),
]);

// ---------------------------------------------------------------- declared gaps
//
// The gaps in capabilities/declared_gaps.mjs are part of the public contract: a caller
// that cannot be answered should be able to NAME the missing capability rather than
// guess that one exists. They reach the MCP surface twice — in the server instructions
// every client receives at initialize, and as one read-only tool for a client that only
// reads tools/list. Both are derived from that single declaration; neither restates it.

const CAPABILITY_GAPS_SCHEMA_REFERENCE = "mcp.list_capability_gaps.contract@1";

const NEAREST_TOOL_BY_CAPABILITY = new Map(
  MCP_REGISTERED_AND_PILOT_TOOL_BINDINGS
    .filter(({ capabilityReference }) => capabilityReference)
    .map(({ capabilityReference, name }) => [capabilityReference, name]),
);

function resolveNearestTools(gap) {
  return gap.nearest.map((reference) => {
    const tool = NEAREST_TOOL_BY_CAPABILITY.get(reference);
    // A gap whose nearest capability has no public tool would advertise a dead end.
    if (!tool) throw new Error(`declared gap ${gap.id} names an unpublished capability: ${reference}`);
    return tool;
  });
}

const declaredGapProblems = validateDeclaredCapabilityGaps();
if (declaredGapProblems.length > 0) throw new Error(`declared capability gaps are incomplete: ${declaredGapProblems.join("; ")}`);

/** The declared gaps as the machine surface publishes them, tool names resolved. */
export const MCP_DECLARED_CAPABILITY_GAPS = Object.freeze(DECLARED_CAPABILITY_GAPS.map((gap) => Object.freeze({
  gap: gap.id,
  question: gap.question,
  meaning: gap.meaning,
  nearest_capability_references: Object.freeze([...gap.nearest]),
  nearest_tools: Object.freeze(resolveNearestTools(gap)),
})));

const CAPABILITY_GAPS_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["schema", "gaps"],
  properties: {
    schema: { type: "string", const: DECLARED_CAPABILITY_GAPS_SCHEMA },
    gaps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["gap", "question", "meaning", "nearest_capability_references", "nearest_tools"],
        properties: {
          gap: { type: "string" },
          question: { type: "string" },
          meaning: { type: "string" },
          nearest_capability_references: { type: "array", items: { type: "string" } },
          nearest_tools: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
});

const CAPABILITY_GAPS_SUMMARY = MCP_DECLARED_CAPABILITY_GAPS
  .map(({ gap, question, nearest_tools: nearest }) => `${gap} (${question} — nearest tools: ${nearest.join(", ")})`)
  .join("; ");

const MCP_CAPABILITY_GAPS_TOOL = Object.freeze({
  name: "list_capability_gaps",
  description: `List the capability gaps CityScroll declares about itself, so a caller can name what this endpoint does not answer instead of assuming a tool for it exists. Declared gaps: ${CAPABILITY_GAPS_SUMMARY}. Takes no input, reads no records, and returns only this published declaration.`,
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
  outputSchema: CAPABILITY_GAPS_OUTPUT_SCHEMA,
  annotations: MCP_PUBLIC_READ_ANNOTATIONS,
});

const MCP_CAPABILITY_GAPS_BINDING = Object.freeze({
  name: "list_capability_gaps",
  operationClass: "read",
  schemaReference: CAPABILITY_GAPS_SCHEMA_REFERENCE,
  contractReference: CAPABILITY_GAPS_SCHEMA_REFERENCE,
  annotations: MCP_PUBLIC_READ_ANNOTATIONS,
});

export const MCP_TOOLS = [
  ...MCP_REGISTERED_AND_PILOT_TOOLS.map((tool) => (DATED_TOOLS.includes(tool.name) ? { ...tool, outputSchema: { ...tool.outputSchema,
    properties: { ...tool.outputSchema.properties, record_dates: RECORD_DATES_OUTPUT_SCHEMA },
  } } : tool)),
  MCP_CAPABILITY_GAPS_TOOL,
].map((tool) =>
  tool.annotations === MCP_PUBLIC_READ_ANNOTATIONS ? { ...tool, inputSchema: { ...tool.inputSchema,
    properties: { ...tool.inputSchema.properties,
      identifier_path: { type: "string", maxLength: 1024, description: "JSON Pointer to the identifier array named by a continuation." },
      identifier_offset: { type: "integer", minimum: 0, description: "Offset for identifier arrays only; use the returned continuation with unchanged result filters." },
      identifier_limit: { type: "integer", minimum: 1, maximum: RESEARCH_IDENTIFIER_SAMPLE_MAXIMUM, default: RESEARCH_IDENTIFIER_SAMPLE_DEFAULT, description: "Maximum identifiers per array; counts and replay continuations accompany sampled arrays." },
    } } } : tool);

export const MCP_TOOL_BINDINGS = Object.freeze([
  ...MCP_REGISTERED_AND_PILOT_TOOL_BINDINGS,
  MCP_CAPABILITY_GAPS_BINDING,
]);

/** The declaration a caller receives from `list_capability_gaps`. */
export function declaredCapabilityGapsResult() {
  return { schema: DECLARED_CAPABILITY_GAPS_SCHEMA, gaps: MCP_DECLARED_CAPABILITY_GAPS.map((gap) => ({ ...gap, nearest_capability_references: [...gap.nearest_capability_references], nearest_tools: [...gap.nearest_tools] })) };
}

/**
 * Server-level instructions returned at initialize. Short on purpose: what the endpoint
 * is, then the declared gaps, which are the only part a caller cannot discover from a
 * tool listing alone.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  "CityScroll publishes New York City public records. Every tool answers from a published record and returns its source and freshness; none of them opine, and none of them predict.",
  "",
  "Declared gaps — questions this endpoint does not answer:",
  ...MCP_DECLARED_CAPABILITY_GAPS.map(({ gap, question, meaning, nearest_tools: nearest }) => (
    `- ${gap} — ${question} ${meaning} Nearest available tools: ${nearest.join(", ")}.`
  )),
  "",
  "When a request falls into a declared gap, name the gap by its id, say that it is a declared limit of this endpoint rather than a missing record, and offer what the nearest tools do publish. The same list is available as structured data from the list_capability_gaps tool.",
].join("\n");

export const MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS = Object.freeze(
  MCP_TOOL_BINDINGS.filter(({ capabilityReference, authorityClass }) => (
    capabilityReference && authorityClass === "public_read"
  )),
);

/**
 * Contract-surface tools: read-only tools that answer from this repository's own
 * published contract rather than from a record. They hold no capability, reach no
 * store, and return nothing an anonymous caller could not already read, which is what
 * lets a scoped machine-client profile carry one without widening its data grant.
 */
export const MCP_CONTRACT_SURFACE_TOOL_BINDINGS = Object.freeze(
  MCP_TOOL_BINDINGS.filter(({ capabilityReference, contractReference, operationClass, storeAccess }) => (
    !capabilityReference && contractReference && operationClass === "read" && !storeAccess
  )),
);
