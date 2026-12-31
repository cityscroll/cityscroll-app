#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFacilitySearchConsumerBytes,
} from "../capabilities/facility_search.mjs";

import { buildAgencySearchDocuments } from "../site/agency_search_producer.mjs";
import { buildCommitteeSearchDocuments } from "../site/committee_search_producer.mjs";
import { buildExamSearchDocuments } from "../site/exam_search_producer.mjs";
import { buildLandSearchDocuments } from "../site/land_search_producer.mjs";
import { buildBoardSearchDocuments } from "../site/board_search_producer.mjs";
import { buildCommunityBoardDecisionSearchDocuments } from "../site/community_board_decision_search_producer.mjs";
import { buildMeetingSearchDocuments } from "../site/meeting_search_producer.mjs";
import { buildCouncilMatterSearchDocuments } from "../site/council_matter_search_producer.mjs";
import { buildParcelSearchDocuments } from "../site/parcel_search_producer.mjs";
import { buildPeopleSearchDocuments } from "../site/people_search_producer.mjs";
import { buildCommunityBoardPersonSearchDocuments } from "../site/community_board_people_search_producer.mjs";
import { buildCommunityBoardCommitteeSearchDocuments } from "../site/board_search_producer.mjs";
import { buildVendorSearchDocuments, DEFAULT_VENDOR_ALIAS_REGISTRY } from "../site/vendor_search_producer.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { currentConsultations } from "../site/consultation_documents.mjs";
import { buildConsultationSearchDocuments } from "../site/consultation_search_producer.mjs";
import { readSharedProcurementReadModel } from "./lib/procurement_read_model_io.mjs";
import { readSharedMeetingReadModelDocument } from "./lib/shared_meeting_read_model_io.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  SPINE_SOURCE_PATH,
  attachKeywordCoherenceReceipt,
  checkProcurementIndexCoherence,
  formatCoherenceFindings,
} from "./lib/procurement_index_coherence.mjs";
import { expectedHydratedGroupId, inspectHydratedInput } from "./lib/procurement_release_input.mjs";
import {
  buildKeywordSearchIndexShardArtifacts,
  keywordSearchIndexFingerprint,
  readKeywordSearchIndexFromShards,
  writeKeywordSearchIndexShardArtifacts,
} from "../site/keyword_search_index_shards.mjs";

const ROOT = new URL("../", import.meta.url);
const SHARD_DIR = new URL("../worker/src/data/keyword_search_index_shards/", import.meta.url);

function json(relative) {
  return JSON.parse(readFileSync(new URL(relative, ROOT), "utf8"));
}

function latestClock(...values) {
  return values
    .flatMap((value) => String(value || "").split("|"))
    .map((value) => value.trim())
    .filter(Boolean)
    .sort()
    .at(-1) || null;
}

/** The oldest of several sources' days, or none while one of them has none. */
function oldestClock(clocks) {
  return Object.values(clocks).reduce((oldest, day) => (oldest && day && day < oldest ? day : day && oldest), "9999");
}

function compactDocument(document) {
  const provenance = document?.provenance || {};
  const communityBoardContext = provenance.board_id
    ? {
      board_id: provenance.board_id,
      board_name: provenance.board_name || null,
      borough: provenance.borough || null,
      district: provenance.district || null,
      publisher_name: provenance.publisher_name || null,
      publisher_identifier: provenance.publisher_identifier || null,
      publisher_person_id: provenance.publisher_person_id || null,
      publisher_committee_names: provenance.publisher_committee_names || [],
      reviewed_aliases: provenance.reviewed_aliases || [],
      topic_facets: provenance.topic_facets || [],
      role_keys: provenance.role_keys || [],
      role_labels: provenance.role_labels || [],
      institution_label: provenance.institution_label || null,
      institution_context: provenance.institution_context || null,
    }
    : null;
  const decisionContext = document?.object_type === "community_board_decision"
    ? {
      candidate_id: provenance.candidate_id || null,
      meeting_date: provenance.meeting_date || null,
      case_number: provenance.case_number || null,
      authority_name: provenance.authority_name || null,
      subject_topics: Array.isArray(provenance.subject_topics) ? provenance.subject_topics : [],
      address_phrases: Array.isArray(provenance.address_phrases) ? provenance.address_phrases : [],
      kind_label: provenance.kind_label || "Board decision",
    }
    : null;
  return {
    schema: document.schema,
    object_ref: document.object_ref,
    object_type: document.object_type,
    domain: document.domain,
    canonical_href: document.canonical_href,
    title: document.title,
    summary: document.summary,
    search_text: document.search_text,
    source_family: document.source_family,
    source_observation_refs: document.source_observation_refs,
    process_role: document.process_role,
    classification: document.classification,
    provenance: {
      producer: provenance.producer,
      source_system: provenance.source_system || provenance.source_contract || null,
      source_freshness: provenance.source_freshness || {
        generated_at: provenance.read_model_generated_at
          || provenance.materialized_at
          || provenance.source_retrieved_at
          || null,
      },
      browse_record: provenance.browse_record || null,
      notice_evidence: provenance.notice_evidence || [],
      alias_object_refs: provenance.alias_object_refs || [],
      ...(provenance.search_aliases?.length ? { search_aliases: provenance.search_aliases } : {}),
      ...(provenance.identifier_values?.length ? { identifier_values: provenance.identifier_values } : {}),
      ...(provenance.site_history ? { site_history: provenance.site_history } : {}),
      ...(communityBoardContext ? { community_board_context: communityBoardContext } : {}),
      ...(decisionContext ? decisionContext : {}),
    },
    outcome: document.outcome || "indexed",
    coverage_state: document.coverage_state || "matched",
  };
}

function family(source, asOf, corpora) {
  const documents = corpora.flatMap((corpus) => corpus.documents || []).map(compactDocument);
  return {
    source,
    as_of: asOf || null,
    source_row_count: corpora.reduce((sum, corpus) => (
      sum + Number(corpus.coverage?.source_count ?? corpus.coverage?.total_count ?? corpus.counts?.total ?? 0)
    ), 0),
    indexed_count: documents.length,
    coverage: corpora.map((corpus) => corpus.coverage || corpus.counts || null),
    documents,
  };
}

const people = json("site/data/person_hub_lookup.json");
const agencies = json("site/data/agency_constellation_lookup.json");
const vendors = json("site/data/entity_intelligence_lookup.json");
const vendorAliases = DEFAULT_VENDOR_ALIAS_REGISTRY;
const communityBoards = json("site/data/community_board_constellation_lookup.json");
const agencyIdentityReport = json("site/data/agency_route_identity_report.json");
const agencyPublisherCrosswalk = json("worker/src/data/agency_crosswalk.json");
const land = json("site/data/zap_projects_warehouse_lookup.json");
const meetings = readSharedMeetingReadModelDocument(new URL("site/data/shared_meeting_read_model.json", ROOT));
const councilLandMatterLinks = json("site/data/council_land_matter_links.json");
const exams = json("site/data/staffing_exams.json");
const parcels = json("site/data/property_cross_domain_lookup.json");
const propertyResidents = json("site/data/property_resident_snapshot.json");
const FACILITY_RELEASE_PATH = "site/data/facility_history_lookup.json";
const facilityReleaseArgIndex = process.argv.indexOf("--facility-release");
const requireFacilityRelease = process.argv.includes("--require-facility-release");
const facilitySearchInput = facilityReleaseArgIndex >= 0 ? process.argv[facilityReleaseArgIndex + 1] : FACILITY_RELEASE_PATH;
const facilitySearchInputPath = resolve(fileURLToPath(ROOT), facilitySearchInput || FACILITY_RELEASE_PATH);
let facilitySearchProjection = null;
let facilitySearchConsumer = null;
if (existsSync(facilitySearchInputPath)) {
  const releaseBytes = readFileSync(facilitySearchInputPath);
  facilitySearchConsumer = buildFacilitySearchConsumerBytes(releaseBytes, {
    buildCommit: process.env.GITHUB_SHA || process.env.COMMIT_SHA || null,
  });
  facilitySearchProjection = facilitySearchConsumer;
} else if (facilityReleaseArgIndex >= 0 || requireFacilityRelease) {
  console.error(`facility history release is required but missing: ${facilitySearchInputPath}`);
  process.exit(1);
}
const committees = json("site/data/committee_graph_lookup.json");
const communityBoardPeople = json("site/data/community_board_people.json");
const communityBoardCommittees = json("site/data/non_council_outcome_sources/community_board_committees.json");
const procurements = readSharedProcurementReadModel(new URL("../site/data/shared_procurement_read_model.json", import.meta.url));
const peopleCorpus = buildPeopleSearchDocuments(people);
const agencyCorpus = buildAgencySearchDocuments(agencies, {
  identityReport: agencyIdentityReport,
  publisherCrosswalk: agencyPublisherCrosswalk,
});
const vendorCorpus = buildVendorSearchDocuments(vendors, { aliasRegistry: vendorAliases });
// Production completeness is over currently eligible Vendor documents. Tentative
// or unpublished roots stay outside the indexed family and are receipted below.
const eligibleVendorCorpus = {
  documents: vendorCorpus.documents,
  coverage: {
    ...vendorCorpus.coverage,
    state: vendorCorpus.documents.length ? "matched" : "empty",
    reason: vendorCorpus.documents.length
      ? "eligible_vendor_read_model_indexed"
      : "vendor_read_model_has_no_entries",
    source_count: vendorCorpus.documents.length,
    total_count: vendorCorpus.documents.length,
    indexed_count: vendorCorpus.documents.length,
    not_indexed_count: 0,
  },
};
const excludedVendorRoots = (Array.isArray(vendorCorpus.outcomes) ? vendorCorpus.outcomes : [])
  .filter((row) => row?.outcome && row.outcome !== "indexed")
  .map((row) => ({
    entity_ref: row.entity_ref || null,
    outcome: row.outcome,
    reason: row.reason || null,
  }));
const parcelCorpus = buildParcelSearchDocuments(parcels, {
  residentSnapshot: propertyResidents,
  ...(facilitySearchProjection ? { facilitySearch: facilitySearchProjection } : {}),
});
if (facilitySearchProjection) land.facility_search = facilitySearchProjection;
const communityBoardResolutionPilot = json("site/data/community_board_resolution_pilot.json");
const communityBoardCorpus = buildBoardSearchDocuments(communityBoards, {
  resolutionPilot: communityBoardResolutionPilot,
});
const communityBoardDecisionCorpus = buildCommunityBoardDecisionSearchDocuments(
  communityBoardResolutionPilot,
  { boardLookup: communityBoards },
);
const communityBoardPeopleCorpus = buildCommunityBoardPersonSearchDocuments(communityBoardPeople, {
  boardLookup: communityBoards,
  committeeRegistry: communityBoardCommittees,
});
const communityBoardCommitteeCorpus = buildCommunityBoardCommitteeSearchDocuments(communityBoardCommittees, {
  boardLookup: communityBoards,
});
const committeeCorpus = buildCommitteeSearchDocuments(committees);
const procurementCorpus = buildProcurementSearchDocuments(procurements);

const output = {
  schema: "cityscroll.keyword_search_index.v1",
  generated_at: latestClock(
    people.retrieved_at,
    communityBoardPeople.observed_on,
    agencies.generated_at,
    vendors.generated_at,
    communityBoards.generated_at,
    land.materialized_at,
    meetings.generated_at,
    exams.generated_at,
    parcels.generated_at,
    propertyResidents.generated_at,
    committees.generated_at,
    communityBoardCommittees.observed_on,
    procurements.generated_at,
  ),
  match_mode: "keyword",
  families: {
    people: family(
      "NYC Council and Community Board people",
      latestClock(people.retrieved_at, communityBoardPeople.observed_on),
      [peopleCorpus, communityBoardPeopleCorpus],
    ),
    agencies: family(
      "CityScroll agency profiles",
      agencies.generated_at,
      [agencyCorpus],
    ),
    "people-organizations": family(
      "CityScroll agency profiles",
      agencies.generated_at,
      [agencyCorpus],
    ),
    vendors: family(
      "CityScroll vendor profiles from cross-domain entity intelligence",
      vendors.generated_at,
      [eligibleVendorCorpus],
    ),
    community_boards: family(
      "NYC Community Board institutions and admitted board decisions",
      latestClock(communityBoards.generated_at, communityBoardResolutionPilot.reviewed_on),
      [communityBoardCorpus, communityBoardDecisionCorpus],
    ),
    land: family(
      "NYC Open Data Zoning Application Portal projects",
      land.materialized_at,
      [buildLandSearchDocuments(land)],
    ),
    meetings: family(
      "City Record, City Council calendar, and official community-board meeting snapshots",
      meetings.generated_at,
      [buildMeetingSearchDocuments(meetings), buildCouncilMatterSearchDocuments(councilLandMatterLinks)],
    ),
    exams: family(
      "Department of Citywide Administrative Services exam schedule",
      exams.data_current_as_of || exams.generated_at,
      [buildExamSearchDocuments(exams)],
    ),
    parcels: family(
      "City property parcels by exact BBL",
      oldestClock(parcels.provenance?.property_feed?.input_dates || { built: parcels.generated_at }),
      [parcelCorpus],
    ),
    committees: family(
      "New York City Council and Community Board committees",
      latestClock(committees.generated_at, communityBoardCommittees.observed_on),
      [committeeCorpus, communityBoardCommitteeCorpus],
    ),
    procurements: family(
      "PASSPort, Checkbook NYC, and City Record procurement observations",
      procurements.generated_at,
      [procurementCorpus],
    ),
    consultations: family(
      "Retained organizer-linked public consultation rounds",
      currentConsultations().observed_at,
      [buildConsultationSearchDocuments()],
    ),
  },
  build_receipt: {
    source_artifacts: {
      people: "site/data/person_hub_lookup.json",
      agencies: "site/data/agency_constellation_lookup.json",
      vendors: "site/data/entity_intelligence_lookup.json",
      vendor_aliases: "site/vendor_search_producer.mjs",
      community_boards: "site/data/community_board_constellation_lookup.json",
      community_board_decisions: "site/data/community_board_resolution_pilot.json",
      land: "site/data/zap_projects_warehouse_lookup.json",
      meetings: "site/data/shared_meeting_read_model.json",
      council_land_matter_links: "site/data/council_land_matter_links.json",
      exams: "site/data/staffing_exams.json",
      parcels: "site/data/property_cross_domain_lookup.json",
      property_residents: "site/data/property_resident_snapshot.json",
      ...(facilitySearchProjection ? {
        facility_search: FACILITY_RELEASE_PATH,
        facility_search_input_sha256: facilitySearchConsumer.input_sha256,
        facility_search_producer_build_commit: facilitySearchConsumer.producer_build_commit,
      } : {}),
      committees: "site/data/committee_graph_lookup.json",
      community_board_people: "site/data/community_board_people.json",
      community_board_committees: "site/data/non_council_outcome_sources/community_board_committees.json",
      procurements: "site/data/shared_procurement_read_model.json",
      consultations: "site/data/consultations.json and site/consultation_publisher_adapters.mjs",
    },
    excluded_artifacts: ["worker/src/data/ocp_awards_warehouse_lookup.json"],
    excluded_vendor_roots: excludedVendorRoots,
    vendor_root_counts: {
      source_roots: Number(vendorCorpus.coverage?.total_count ?? 0),
      eligible_indexed: eligibleVendorCorpus.documents.length,
      excluded: excludedVendorRoots.length,
    },
  },
};
const stamped = attachKeywordCoherenceReceipt({
  readModel: procurements,
  keywordIndex: output,
});
const rootDir = fileURLToPath(ROOT);
const hydration = inspectHydratedInput(rootDir);
const modelManifest = JSON.parse(readFileSync(new URL("../site/data/shared_procurement_read_model.json", import.meta.url), "utf8"));
let sourceEvidence = {};
if (hydration.state === "stale" || hydration.state === "invalid") {
  const groupId = hydration.receipt?.group_id || null;
  sourceEvidence = {
    hydratedGroup: { groupId, expectedGroupId: expectedHydratedGroupId(groupId) },
    hydrationDigest: {
      expected: hydration.receipt?.input_digest || null,
      actual: hydration.actualDigest || null,
    },
    sourceCohort: modelManifest.source_cohort || null,
  };
} else if (hydration.state === "hydrated") {
  const groupId = hydration.receipt.group_id;
  sourceEvidence = {
    hydratedGroup: { groupId, expectedGroupId: expectedHydratedGroupId(groupId) },
    hydrationDigest: { expected: hydration.receipt.input_digest, actual: hydration.actualDigest },
    sourceCohort: modelManifest.source_cohort || null,
  };
} else {
  const spinePath = fileURLToPath(new URL(`../${SPINE_SOURCE_PATH}`, import.meta.url));
  const awardsPath = fileURLToPath(new URL(`../${AWARDS_SOURCE_PATH}`, import.meta.url));
  const mtaPath = fileURLToPath(new URL(`../${MTA_SOURCE_PATH}`, import.meta.url));
  if (existsSync(spinePath) && existsSync(awardsPath)) {
    sourceEvidence = {
      spineBytes: readFileSync(spinePath),
      awardsBytes: readFileSync(awardsPath),
      mtaBytes: existsSync(mtaPath) ? readFileSync(mtaPath) : null,
      sourceCohort: modelManifest.source_cohort || null,
    };
  }
}
const coherence = checkProcurementIndexCoherence({
  readModel: procurements,
  keywordIndex: stamped,
  ...sourceEvidence,
});
if (!coherence.ok) {
  console.error(formatCoherenceFindings(coherence.findings));
  process.exit(1);
}
const serialized = `${JSON.stringify(stamped, null, 2)}\n`;
const artifacts = buildKeywordSearchIndexShardArtifacts(stamped);
if (process.argv.includes("--check")) {
  let indexed;
  try {
    indexed = readKeywordSearchIndexFromShards(SHARD_DIR);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exit(1);
  }
  if (keywordSearchIndexFingerprint(indexed) !== artifacts.manifest.logical_index.sha256) {
    console.error(`stale keyword search index shards: ${fileURLToPath(SHARD_DIR)}`);
    process.exit(1);
  }
  console.log(`keyword search index current (${Buffer.byteLength(serialized)} bytes)`);
} else {
  writeKeywordSearchIndexShardArtifacts(artifacts, SHARD_DIR);
  const compressedBytes = artifacts.shards.reduce((sum, shard) => sum + shard.gzip.byteLength + shard.brotli.byteLength, 0);
  console.log(`wrote ${artifacts.shards.length} keyword search family shards (${Buffer.byteLength(serialized)} logical bytes, ${compressedBytes} compressed bytes)`);
}
