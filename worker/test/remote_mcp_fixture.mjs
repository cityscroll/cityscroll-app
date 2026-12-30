import "../../test/helpers/attach_land_projects_presentation.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { executeNoticeGet } from "../../capabilities/notice_get.mjs";
import { executeEntityDossier } from "../../capabilities/entity_dossier.mjs";
import { executeEntityRelationships } from "../../capabilities/entity_relationships.mjs";
import { executeNoticeSearch } from "../../capabilities/notice_search.mjs";
import { executeContractGet, executeContractsBrowse } from "../../capabilities/contracts.mjs";
import { executeContractsAnalysis } from "../../capabilities/contracts_analysis.mjs";
import { executeMeetingGet, executeMeetingsBrowse } from "../../capabilities/meetings.mjs";
import { executePeopleGet, executeOrganizationsBrowse } from "../../capabilities/people_organizations.mjs";
import { executeLandProjectGet, executeLandProjectsBrowse } from "../../capabilities/land_projects.mjs";
import { executeRulesBrowse } from "../../capabilities/rules.mjs";
import { executeExamsBrowse } from "../../capabilities/exams.mjs";
import { executeLandDecisionPathGet } from "../../capabilities/land_decision_path.mjs";
import { buildSharedProcurementReadModel } from "../../site/shared_procurement_read_model.mjs";
import { vendorPaymentReader, workerD1EntityDossier } from "../src/entity_dossier.mjs";
import { workerD1NoticeSearch } from "../src/lib/notices.mjs";
import { mcpExamsBrowseInput, mcpFederatedSearchInput, mcpMeetingsBrowseInput, mcpNoticeGetInput, mcpNoticeSearchInput, mcpRulesBrowseInput, workerExamsBrowse, workerRulesBrowse } from "../src/mcp.mjs";
import { mcpContractsAnalysisInput } from "../src/contracts.mjs";
import { executeProcurementOversight } from "../../capabilities/procurement_oversight.mjs";
import { executeBidOpeningsBrowse } from "../../capabilities/bid_openings.mjs";
import { mcpBidOpeningsBrowse, mcpBidOpeningsBrowseInput } from "../src/bid_openings.mjs";
import { mcpProcurementOversightInput, workerProcurementOversight } from "../src/procurement_oversight.mjs";
import { executeVendorPayments } from "../../capabilities/vendor_payments.mjs";
import { mcpVendorPaymentsInput, workerVendorPayments } from "../src/vendor_payments.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";
import { executeVendorContractRecord } from "../../capabilities/vendor_contract_record.mjs";
import { mcpVendorContractRecordInput, workerVendorContractRecord } from "../src/vendor_contract_record.mjs";
import { vendorContractRecordFiles } from "./vendor_contract_record_fixture.mjs";
import { executeCapitalProject } from "../../capabilities/capital_projects.mjs";
import { mcpCapitalProjectInput, workerCapitalProjects } from "../src/capital_projects.mjs";
import { capitalProjectFiles } from "./capital_projects_fixture.mjs";
import { executeMtaContracts } from "../../capabilities/mta_contracts.mjs";
import { mcpMtaContractsInput, workerMtaContracts } from "../src/mta_contracts.mjs";
import { mtaContractFiles } from "./mta_contracts_fixture.mjs";
import { executeContractsEndingBrowse } from "../../capabilities/contracts_ending.mjs";
import { workerContractsEndingBrowse } from "../src/contracts_ending.mjs";
import { executeLeadCases } from "../../capabilities/leads.mjs";
import { workerLeadCases, workerLeadGet, workerLeadsList } from "../src/leads.mjs";
import { leadCaseFiles } from "./leads_fixture.mjs";
import { workerNoticeGet } from "../src/notice.mjs";
import { workerD1EntityRelationships } from "../src/public_relationship_graph.mjs";
import { executeFederatedSearchPage, workerFederatedSearch } from "../src/search.mjs";
import { workerContractsAnalysis, workerProcurementContracts } from "../src/contracts.mjs";
import { workerPeopleOrganizations } from "../src/people_organizations.mjs";
import { workerMeetingGet, workerMeetingsBrowse } from "../src/hearings.mjs";
import { workerLandProjects } from "../src/land_projects.mjs";
import { buildProcurementBrowseCapabilityIndex } from "../../site/procurement_browse_capability_index.mjs";

// Published bid records, cut to a few openings.
const BID_LEDGER_SLICE = JSON.parse(readFileSync(new URL("./fixtures/bid-ledger/release-slice.json", import.meta.url), "utf8"));

// A published list of contracts by end date, made from invented rows.
const CONTRACTS_ENDING_SLICE = JSON.parse(readFileSync(new URL("./fixtures/contracts-ending/release-slice.json", import.meta.url), "utf8"));
const contractsEndingFiles = () => Object.fromEntries(Object.entries(CONTRACTS_ENDING_SLICE).map(([name, document]) => [`contracts-ending/${name}`, document]));

export const CAPABILITY_TOOL_CASES = Object.freeze([
  Object.freeze({
    capabilityReference: "search.federated@1",
    name: "search_federated",
    arguments: Object.freeze({ query: "acme construction", limit: 10 }),
  }),
  Object.freeze({
    capabilityReference: "notice.search@1",
    name: "search_notices",
    arguments: Object.freeze({
      query: "acme construction",
      agency: "Department of Design and Construction",
      limit: 10,
    }),
  }),
  Object.freeze({
    capabilityReference: "notice.get@1",
    name: "get_notice",
    arguments: Object.freeze({ request_id: "20260730002" }),
  }),
  Object.freeze({
    capabilityReference: "entity.dossier.get@1",
    name: "get_entity_dossier",
    arguments: Object.freeze({ entity_id: "vendor:stem:ACME CONSTRUCTION" }),
  }),
  Object.freeze({
    capabilityReference: "entity.relationships.get@1",
    name: "get_entity_relationships",
    arguments: Object.freeze({
      entity_id: "vendor:stem:ACME CONSTRUCTION",
      depth: 2,
      fan_out: 12,
    }),
  }),
  Object.freeze({
    capabilityReference: "contract.get@1",
    name: "get_contract",
    arguments: Object.freeze({ procurement_id: "procurement:contract:CT-REMOTE" }),
  }),
  Object.freeze({
    capabilityReference: "contracts.browse@1",
    name: "browse_contracts",
    arguments: Object.freeze({ vendor: "Remote Vendor", limit: 1 }),
  }),
  Object.freeze({
    capabilityReference: "bid_openings.browse@1",
    name: "browse_bid_openings",
    arguments: Object.freeze({ number: "82626B0055" }),
  }),
  Object.freeze({
    capabilityReference: "contracts.ending.browse@1",
    name: "browse_contracts_ending",
    arguments: Object.freeze({ months: 12, agency: "department-of-example-parks" }),
  }),
  Object.freeze({
    capabilityReference: "contracts.analysis@1",
    name: "analyze_contracts",
    arguments: Object.freeze({ group_by: "agency", measure: "count", limit: 10 }),
  }),
  // Answered from a published slice of the payment totals.
  Object.freeze({
    capabilityReference: "vendor.payments.get@1",
    name: "get_vendor_payments",
    arguments: Object.freeze({ company: "AECOM USA Inc" }),
  }),
  Object.freeze({
    capabilityReference: "vendor.contract_record.get@1",
    name: "get_vendor_contract_record",
    arguments: Object.freeze({ company: "NORTH PIER BUILDERS INC" }),
  }),
  // Answered from a published slice of the State's yearly list of MTA contracts.
  Object.freeze({
    capabilityReference: "mta.contracts.get@1",
    name: "get_mta_contracts",
    arguments: Object.freeze({ contract: "C3PSC-96-2439" }),
  }),
  // Answered from a published slice of the capital project histories.
  Object.freeze({
    capabilityReference: "capital.projects.get@1",
    name: "get_capital_project",
    arguments: Object.freeze({ project: "RED-366" }),
  }),
  // Answered from the committed oversight read model the Worker bundles, so the
  // receipt's hash is the hash of the published answer.
  Object.freeze({
    capabilityReference: "procurement.oversight.get@1",
    name: "get_procurement_oversight",
    arguments: Object.freeze({ agency: "citywide-administrative-services" }),
  }),
  // The first two are answered from the committed lead file the Worker bundles.
  Object.freeze({
    capabilityReference: "leads.list@1",
    name: "list_leads",
    arguments: Object.freeze({ mismatch: "Dates out of order", limit: 5 }),
  }),
  Object.freeze({
    capabilityReference: "leads.get@1",
    name: "get_lead",
    arguments: Object.freeze({ slug: "short-deadlines" }),
  }),
  Object.freeze({
    capabilityReference: "leads.cases.get@1",
    name: "get_case",
    arguments: Object.freeze({ lead: "short-deadlines", page: 2 }),
  }),
  Object.freeze({
    capabilityReference: "people.get@1",
    name: "get_person_or_organization",
    arguments: Object.freeze({ entity_id: "official:425" }),
  }),
  Object.freeze({
    capabilityReference: "organizations.browse@1",
    name: "browse_organizations",
    arguments: Object.freeze({ kind: "agency", query: "childrens", limit: 1 }),
  }),
  Object.freeze({
    capabilityReference: "meeting.get@1",
    name: "get_meeting",
    arguments: Object.freeze({ meeting_id: "meeting:city_record:REMOTE-HEARING" }),
  }),
  Object.freeze({
    capabilityReference: "meetings.browse@1",
    name: "browse_meetings",
    arguments: Object.freeze({ from: "2026-08-17", to: "2026-08-18", limit: 1 }),
  }),
  Object.freeze({
    capabilityReference: "rules.browse@1",
    name: "browse_rules",
    arguments: Object.freeze({ stage: "public_process", limit: 5 }),
  }),
  Object.freeze({
    capabilityReference: "exams.browse@1",
    name: "browse_exams",
    arguments: Object.freeze({ status: "open", as_of: "2026-08-18", limit: 5 }),
  }),
  Object.freeze({
    capabilityReference: "land.project.get@1",
    name: "get_land_project",
    arguments: Object.freeze({ project_id: "2024Q0356" }),
  }),
  Object.freeze({
    capabilityReference: "land.projects.browse@1",
    name: "browse_land_projects",
    arguments: Object.freeze({ procedure: "elurp", limit: 5 }),
  }),
  Object.freeze({
    capabilityReference: "land.decision_path.get@1",
    name: "get_land_decision_path",
    arguments: Object.freeze({ project_id: "2024Q0356" }),
  }),
]);

class MockKV {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.has(key) ? this.store.get(key) : null; }
  async put(key, value) { this.store.set(key, String(value)); }
  async delete(key) { this.store.delete(key); }
}

const FIXTURE = JSON.parse(readFileSync(
  new URL("../../test/fixtures/capability_semantic_scout.json", import.meta.url),
  "utf8",
));
const PEOPLE_ORGANIZATIONS_MODEL = JSON.parse(readFileSync(
  new URL("../../site/data/people_organizations_read_model.json", import.meta.url),
  "utf8",
));
const RULES_READ_MODEL = Object.freeze({
  domain: "rules",
  retrieved_at: "2026-08-18T20:00:00.000Z",
  window_days: 180,
  source: Object.freeze({ system: "city_record", dataset_id: "dg92-zbpx" }),
  rows: Object.freeze([
    Object.freeze({
      request_id: "20260801001",
      title: "REMOTE FIXTURE PROPOSED RULE RELATING TO SIDEWALK SHEDS",
      agency: "Buildings",
      type_of_notice_description: "Public Hearings",
      start_date: "2026-08-01",
      source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260801001",
      rule_evidence: Object.freeze({ lifecycle_status: "proposal" }),
    }),
    Object.freeze({
      request_id: "20260802002",
      title: "Notice of Adoption of Remote Fixture Rule",
      agency: "Sanitation",
      type_of_notice_description: "Notice",
      start_date: "2026-08-02",
      source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260802002",
      rule_evidence: Object.freeze({ lifecycle_status: "adopted" }),
    }),
  ]),
});

const EXAMS_READ_MODEL = Object.freeze({
  generated_at: "2026-08-18",
  open_window_as_of: "2026-08-18",
  sources: Object.freeze([Object.freeze({ id: "dcas-open-competitive", verified_at: "2026-08-18", stale_after_days: 35 })]),
  exams: Object.freeze([
    Object.freeze({
      exam_number: "7000",
      title: "Remote Fixture Analyst",
      application_start: "2026-08-10",
      application_end: "2026-09-10",
      eligibility: "open_competitive",
      schedule_status: "scheduled",
      fee: 0,
      salary_min: 50000,
      official_application_url: "https://www.nyc.gov/examsforjobs",
    }),
  ]),
});

const MEETING_READ_MODEL = Object.freeze({
  schema: "cityscroll.shared_meeting_read_model.v1",
  version: 1,
  generated_at: "2026-08-18T20:00:00Z",
  freshness: { generated_at: "2026-08-18T20:00:00Z", checked_at: "2026-08-18T20:01:00Z" },
  sources: { city_record: { status: "available", row_count: 1 } },
  rows: [{
    object_type: "meeting",
    meeting_id: "meeting:city_record:REMOTE-HEARING",
    source_system: "city_record",
    source_record_id: "REMOTE-HEARING",
    request_id: "REMOTE-HEARING",
    title: "Remote public hearing",
    event_date: "2026-08-17T18:30:00-04:00",
    source_receipt: { schema: "cityscroll.meeting_source_receipt.v1", status: "ok", observed_at: "2026-08-15T12:00:00Z" },
    source_record: { source_system: "city_record", identifier: "REMOTE-HEARING", receipt: { status: "ok" } },
  }],
});
const NOTICE_SCHEMA = readFileSync(new URL("../migrations/0001_notices.sql", import.meta.url), "utf8");
const NOTICE_FACTS_SCHEMA = readFileSync(new URL("../migrations/0010_notice_facts.sql", import.meta.url), "utf8");
const NOTICE_FTS_SCHEMA = readFileSync(new URL("../migrations/0016_notice_fts.sql", import.meta.url), "utf8");

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}

/**
 * A tool's structured answer without its reading dates, which the connector adds to
 * the provider's result and which grow old with the clock. record_dates.test.mjs
 * covers them.
 */
export function answeredRecords(structuredContent) {
  const { record_dates: _dates, ...records } = structuredContent;
  return records;
}

export function semanticHash(value) {
  const stable = structuredClone(answeredRecords(value));
  if (stable?.retrieval) delete stable.retrieval.duration_ms;
  return createHash("sha256").update(JSON.stringify(canonicalize(stable))).digest("hex");
}

function entityRows(rows) {
  return rows.map((row) => ({
    ...row,
    raw_snapshot: JSON.stringify(row.raw_snapshot || {}),
  }));
}

export function createRemoteMcpFixtureEnv() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(NOTICE_SCHEMA);
  sqlite.exec(NOTICE_FACTS_SCHEMA);
  const insert = sqlite.prepare(`INSERT INTO notices
    (request_id, section, agency, type_of_notice, category, short_title, vendor_name,
     description, contract_amount, contract_amount_valid, start_date, due_date, haystack,
     document_urls, n_documents, structured_facts, raw, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, '{}', ?, ?)`);
  for (const row of FIXTURE.cases.notice_search.source_rows) {
    insert.run(
      row.request_id,
      row.section,
      row.agency,
      row.type_of_notice,
      row.category,
      row.short_title,
      row.vendor_name,
      row.description,
      row.contract_amount,
      row.contract_amount_valid,
      row.start_date,
      row.due_date,
      row.haystack,
      JSON.stringify(row.raw || {}),
      row.ingested_at,
    );
  }
  sqlite.exec(NOTICE_FTS_SCHEMA);
  sqlite.exec(`CREATE TABLE entity_intelligence_meta (id TEXT PRIMARY KEY, generated_at TEXT, observation_count INTEGER, entity_count INTEGER, multi_domain_count INTEGER, summary_json TEXT);
    INSERT INTO entity_intelligence_meta VALUES ('current', '2026-12-29T15:01:05.489Z', 3, 2, 1, '{}');`);

  const procurementModel = buildSharedProcurementReadModel({
    sourceRecords: [
      {
        source_system: "passport_public_contracts",
        source_system_id: "contract:REMOTE:CTR-REMOTE",
        content_hash: "remote-passport-hash",
        normalized_snapshot: JSON.stringify({
          ctr_id: "CTR-REMOTE", epin: "REMOTE-PIN", contract_id: "CT-REMOTE", title: "Remote contract",
          vendor: "Remote Vendor", agency: "Remote Agency", current_amount: 125000,
        }),
        raw_snapshot: "{}",
        ingested_at: "2026-08-18T19:46:32Z",
      },
      {
        source_system: "passport_public_contracts",
        source_system_id: "contract:REMOTE:CTR-OTHER",
        content_hash: "remote-other-hash",
        normalized_snapshot: JSON.stringify({
          ctr_id: "CTR-OTHER", epin: "REMOTE-OTHER-PIN", contract_id: "CT-OTHER", title: "Other contract",
          vendor: "Other Vendor", agency: "Remote Agency", current_amount: 250000,
        }),
        raw_snapshot: "{}",
        ingested_at: "2026-08-18T19:46:32Z",
      },
    ],
    generatedAt: "2026-08-18T20:00:00Z",
    now: "2026-08-18T20:01:00Z",
  });
  const alertState = new MockKV();
  alertState.store.set("hearings:location:v1", JSON.stringify(MEETING_READ_MODEL));

  const dossierRows = entityRows(FIXTURE.cases.entity_dossier.source_rows);
  const relationshipRows = entityRows(FIXTURE.cases.entity_relationships.source_rows);
  const reads = [];
  const DB = {
    prepare(sql) {
      if (/FROM canonical_entity/.test(sql)) {
        const rows = /link_confidence_score/.test(sql) ? dossierRows : relationshipRows;
        return {
          bind() {
            return {
              async all() {
                reads.push({
                  capability_reference: /link_confidence_score/.test(sql)
                    ? "entity.dossier.get@1"
                    : "entity.relationships.get@1",
                  rows_read: rows.length,
                });
                return { results: structuredClone(rows), meta: { rows_read: rows.length } };
              },
            };
          },
        };
      }
      if (/FROM notice_attachments/.test(sql)) {
        return {
          bind() { return this; },
          async all() { return { results: [], meta: { rows_read: 0 } }; },
        };
      }
      const prepared = sqlite.prepare(sql);
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async all() {
          const results = prepared.all(...args);
          reads.push({ capability_reference: "notice.search@1", rows_read: results.length });
          return { results, meta: { rows_read: results.length } };
        },
        async first() {
          const result = prepared.get(...args) ?? null;
          // The day the notices were last read is a date on the answer, not a record read for it.
          if (!sql.includes("ingest_state")) reads.push({ capability_reference: "notice.get@1", rows_read: result ? 1 : 0 });
          return result;
        },
      };
      return statement;
    },
  };

  return {
    env: {
      ...vendorPaymentsDataPlane({
        files: { ...capitalProjectFiles(), ...mtaContractFiles(), ...contractsEndingFiles(), ...leadCaseFiles(), ...vendorContractRecordFiles() },
        releases: {
          "dob-cofo-lookup": "20261229T235053Z-fixture00013",
          "tax-lien-sale-bbl": "20261229T235249Z-fixture00014",
          "mih-project-lookup": "20261229T235246Z-fixture00015",
          "procurement-planning-payload": "20261229T231229Z-fixture00016",
          "entity-intelligence-lookup": "20261229T104451Z-fixture00017",
          "exam-certification-constellation": "20261229T235202Z-fixture00016",
          "official-lobby-influence-lookup": "20261229T235300Z-fixture00018",
          "agency-lobbying-funding": "20261228T015426Z-fixture00019",
          "legal-code": "20261229T235400Z-fixture00020",
          "agency-fiscal-context": "20261230T004500Z-fixture00024",
          "official-committee-memberships-lookup": "20261229T235500Z-fixture00021",
          "ulurp-recommendations-lookup": "20261229T235600Z-fixture00022",
        },
        heads: {
          meetings: {
            group_name: "meetings",
            members: {
              "oath-trial-calendar": "20261229T031402Z-fixture00001",
              "pdc-calendar": "20261228T194814Z-fixture00002",
            },
          },
          land_use: {
            group_name: "land_use",
            members: {
              "bsa-calendar": "20261228T200000Z-fixture00027",
              "property-domain": "20261228T134616Z-fixture00003",
            },
          },
          procurement_catalog: {
            group_name: "procurement_catalog",
            members: {
              "contracts-open": "20261229T171636Z-fixture00004",
            },
          },
          checkbook: {
            group_name: "checkbook",
            members: {
              "contracts-payments": "20261229T165259Z-fixture00005",
            },
          },
          civic: {
            group_name: "civic",
            members: {
              "official-cfb-influence": "20261229T121740Z-fixture00006",
              "official-roll-call-session": "20261228T153632Z-fixture00007",
              "community-board-budget-register": "20261229T121802Z-fixture00008",
            },
          },
          entity_geo: {
            group_name: "entity_geo",
            members: {
              "irs-eo-bmf-ny": "20261229T120823Z-fixture00009",
              "sbs-certified-businesses": "20261223T114852Z-fixture00010",
              "doing-business": "20261227T145250Z-fixture00011",
              "nyc-sca-prequalified-firms": "20261224T233046Z-fixture00012",
              "nys-dol-contractor-registry": "20261229T120900Z-fixture00017",
              "dos-entities": "20261229T121100Z-fixture00023",
            },
          },
          residual_buildings_dob_parcels: {
            group_name: "residual_buildings_dob_parcels",
            members: {
              "e-designation-project-digest": "20261228T012243Z-fixture00024",
              "later-housing-activity": "20261228T012309Z-fixture00025",
            },
          },
          residual_geography_boundaries: {
            group_name: "residual_geography_boundaries",
            members: {
              "neighborhood-gazetteer": "20261228T012334Z-fixture00026",
            },
          },
        },
      }),
      DB,
      SUBS: new MockKV(),
      NL_METER: new MockKV(),
      ALERT_STATE: alertState,
      PROCUREMENT_READ_MODEL: procurementModel,
      buildProcurementBrowseCapabilityIndex,
      ANALYTICAL_PROJECTION: {
        schema: "cityscroll.analytical_projection.v1",
        generated_at: "2026-08-18T20:00:00Z",
        snapshot_date: "2026-08-18",
        population_definition: "Normalized Checkbook NYC registered expense contracts.",
        source_population: { normalized_unique_contracts: 2, source_tag: "checkbook-contracts" },
        rows: [
          { prime_contract_id: "CT-REMOTE", agency: "Remote Agency", prime_vendor: "Remote Vendor", registration_fiscal_year: 2027, current_registered_amount: 125000, original_registered_amount: 125000, city_record_match: "exact" },
          { prime_contract_id: "CT-OTHER", agency: "Remote Agency", prime_vendor: "Other Vendor", registration_fiscal_year: 2027, current_registered_amount: 250000, original_registered_amount: 250000, city_record_match: "none" },
        ],
      },
      PEOPLE_ORGANIZATIONS_READ_MODEL: PEOPLE_ORGANIZATIONS_MODEL,
      RULES_DOMAIN_MODEL: RULES_READ_MODEL,
      EXAMS_READ_MODEL,
      BID_LEDGER_STORE: {
        index: async () => BID_LEDGER_SLICE["index.json"],
        bidders: async () => BID_LEDGER_SLICE["bidders.json"],
        opening: async (path) => ({ document: BID_LEDGER_SLICE[path], sha256: createHash("sha256").update(`${JSON.stringify(BID_LEDGER_SLICE[path])}\n`).digest("hex") }),
      },
    },
    reads,
    close() { sqlite.close(); },
  };
}

export async function directCapabilityResults(env) {
  const results = new Map();
  const argsFor = (name) => CAPABILITY_TOOL_CASES.find((toolCase) => toolCase.name === name).arguments;
  const federatedArgs = argsFor("search_federated");
  results.set("search_federated", await executeFederatedSearchPage(
    workerFederatedSearch(env),
    mcpFederatedSearchInput(federatedArgs),
  ));
  const noticeSearchArgs = argsFor("search_notices");
  results.set("search_notices", await executeNoticeSearch(
    workerD1NoticeSearch(env.DB),
    mcpNoticeSearchInput(noticeSearchArgs),
  ));
  const noticeGetArgs = argsFor("get_notice");
  results.set("get_notice", await executeNoticeGet(
    workerNoticeGet(env, { nowMs: Date.parse("2026-08-04T00:00:00.000Z"), includeExtracted: true }),
    mcpNoticeGetInput(noticeGetArgs),
  ));
  const dossierArgs = argsFor("get_entity_dossier");
  results.set("get_entity_dossier", await executeEntityDossier(
    workerD1EntityDossier(env.DB, { readPayments: vendorPaymentReader(env) }),
    { entityId: dossierArgs.entity_id },
  ));
  const relationshipsArgs = argsFor("get_entity_relationships");
  results.set("get_entity_relationships", await executeEntityRelationships(
    workerD1EntityRelationships(env.DB),
    {
      entityId: relationshipsArgs.entity_id,
      depth: relationshipsArgs.depth,
      fanOut: relationshipsArgs.fan_out,
    },
  ));
  const contractGetArgs = argsFor("get_contract");
  results.set("get_contract", await executeContractGet(
    workerProcurementContracts(env).get,
    { procurementId: contractGetArgs.procurement_id },
  ));
  const contractsBrowseArgs = argsFor("browse_contracts");
  results.set("browse_contracts", await executeContractsBrowse(
    workerProcurementContracts(env).browse,
    { vendor: contractsBrowseArgs.vendor, limit: contractsBrowseArgs.limit },
  ));
  const analysisArgs = argsFor("analyze_contracts");
  results.set("analyze_contracts", await executeContractsAnalysis(
    workerContractsAnalysis(env),
    mcpContractsAnalysisInput(analysisArgs),
  ));
  results.set("get_vendor_payments", await executeVendorPayments(
    workerVendorPayments(env),
    mcpVendorPaymentsInput(argsFor("get_vendor_payments")),
  ));
  results.set("get_vendor_contract_record", await executeVendorContractRecord(
    workerVendorContractRecord(env),
    mcpVendorContractRecordInput(argsFor("get_vendor_contract_record")),
  ));
  results.set("browse_bid_openings", await executeBidOpeningsBrowse(
    mcpBidOpeningsBrowse(env),
    mcpBidOpeningsBrowseInput(argsFor("browse_bid_openings")),
  ));
  results.set("get_capital_project", await executeCapitalProject(
    workerCapitalProjects(env),
    mcpCapitalProjectInput(argsFor("get_capital_project")),
  ));
  results.set("browse_contracts_ending", await executeContractsEndingBrowse(
    workerContractsEndingBrowse(env),
    argsFor("browse_contracts_ending"),
  ));
  results.set("list_leads", workerLeadsList(env).list(argsFor("list_leads")));
  results.set("get_lead", workerLeadGet(env).get(argsFor("get_lead")));
  results.set("get_case", await executeLeadCases(workerLeadCases(env), argsFor("get_case")));
  results.set("get_mta_contracts", await executeMtaContracts(
    workerMtaContracts(env),
    mcpMtaContractsInput(argsFor("get_mta_contracts")),
  ));
  results.set("get_procurement_oversight", await executeProcurementOversight(
    workerProcurementOversight(env),
    mcpProcurementOversightInput(argsFor("get_procurement_oversight")),
  ));
  const peopleGetArgs = argsFor("get_person_or_organization");
  results.set("get_person_or_organization", await executePeopleGet(
    workerPeopleOrganizations(env).get,
    { entityId: peopleGetArgs.entity_id },
  ));
  const organizationsBrowseArgs = argsFor("browse_organizations");
  results.set("browse_organizations", await executeOrganizationsBrowse(
    workerPeopleOrganizations(env).browse,
    {
      kind: organizationsBrowseArgs.kind,
      query: organizationsBrowseArgs.query,
      limit: organizationsBrowseArgs.limit,
    },
  ));
  const meetingArgs = argsFor("get_meeting");
  results.set("get_meeting", await executeMeetingGet(
    workerMeetingGet(env),
    { meetingId: meetingArgs.meeting_id },
  ));
  const meetingsBrowseArgs = argsFor("browse_meetings");
  results.set("browse_meetings", await executeMeetingsBrowse(
    workerMeetingsBrowse(env),
    mcpMeetingsBrowseInput(meetingsBrowseArgs),
  ));
  results.set("browse_rules", await executeRulesBrowse(
    workerRulesBrowse(env),
    mcpRulesBrowseInput(argsFor("browse_rules")),
  ));
  results.set("browse_exams", await executeExamsBrowse(
    workerExamsBrowse(env),
    mcpExamsBrowseInput(argsFor("browse_exams")),
  ));
  const landGetArgs = argsFor("get_land_project");
  results.set("get_land_project", await executeLandProjectGet(
    workerLandProjects(env).get,
    { projectId: landGetArgs.project_id },
  ));
  const landBrowseArgs = argsFor("browse_land_projects");
  results.set("browse_land_projects", await executeLandProjectsBrowse(
    workerLandProjects(env).browse,
    { procedure: landBrowseArgs.procedure, limit: landBrowseArgs.limit },
  ));
  const landDecisionPathArgs = argsFor("get_land_decision_path");
  results.set("get_land_decision_path", await executeLandDecisionPathGet(
    workerLandProjects(env).decisionPath,
    { projectId: landDecisionPathArgs.project_id },
  ));
  return results;
}
