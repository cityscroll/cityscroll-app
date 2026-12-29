import { corsHeaders, isAllowedRequestOrigin } from "./lib/cors.mjs";
import { readSearchDataJson } from "./lib/search_data_files.mjs";
import { workerD1NoticeSearch, toRecord } from "./lib/notices.mjs";
import {
  executeFederatedSearch,
  FEDERATED_SEARCH_CAPABILITY_REFERENCE,
  FEDERATED_SEARCH_LIMITS,
  FEDERATED_SEARCH_PRESENTATION_SCOPES,
  FEDERATED_SEARCH_PROVIDER_ID,
  validateFederatedSearchInput,
} from "../../capabilities/federated_search.mjs";
import { decodeOffsetCursor, encodeOffsetCursor } from "../../capabilities/research_response_limits.mjs";
import {
  executeNoticeSearch,
  NOTICE_SEARCH_CAPABILITY_REFERENCE,
  NOTICE_SEARCH_PROVIDER_ID,
} from "../../capabilities/notice_search.mjs";
import rulesDomainObservations from "../../site/data/rules_domain_observations.json" with { type: "json" };
import {
  buildCityRecordRuleProjectionIndex,
  materializeCityRecordSearchDocument,
} from "../../site/city_record_search_producers.mjs";
import { searchContractAwardDocuments } from "../../site/contract_award_search_producer.mjs";
import {
  UNIVERSAL_SEARCH_COVERAGE_SCHEMA,
  UNIVERSAL_SEARCH_LENS_IDS,
  federateUniversalSearch,
} from "../../site/universal_search_federator.mjs";
import {
  matchKeywordDocument,
  resolveKeywordQuery,
} from "../../site/keyword_matcher.mjs";
import { searchLandKeywordFamily } from "../../site/land_keyword_soda_missfill.mjs";
import {
  exactKeywordDocumentFromD1,
  searchKeywordFamilyFromD1,
  withSharedFamilyMeta,
} from "./lib/search_read_model.mjs";
import { searchLegalCodeFromD1 } from "./lib/legal_code_search.mjs";
import { searchOcpFromD1, lookupOcpFromD1 } from "./lib/ocp_warehouse_lookup.mjs";
import {
  connectionBadgesFromRecord,
  normalizeProcurementTitle,
} from "../../site/procurement_title_normalizer.mjs";
import { projectContractSizeSignals } from "../../site/contract_size_signals.mjs";
import { probePrintedContractIdentifier } from "../../capabilities/printed_identifiers.mjs";
import {
  NAME_RECALL_RECEIPT,
  foldLatinDiacritics,
  matchNameRecallDocument,
  nameRecallFoldedResolved,
} from "../../capabilities/name_recall.mjs";
import { facilityBriefPath, facilityLookupsForQuery } from "../../capabilities/facility_search.mjs";

const MAX_QUERY_LENGTH = 240;
const RESULT_LIMIT = 100;
const CARD_LIMIT = 8;
const RESPONSE_SCHEMA = "cityscroll.keyword_search_response.v1";
const LANE_ORDER = Object.freeze([
  "contracts",
  "people",
  "agencies",
  "people-organizations",
  "community_boards",
  "land",
  "rules",
  "meetings",
  "exams",
  "consultations",
]);
const D1_LANES = Object.freeze({
  contracts: Object.freeze({ domain: "contracts", source: "City Record daily mirror" }),
  rules: Object.freeze({ domain: "rules", source: "City Record daily mirror and bounded Rules projection" }),
});
export const SEARCH_NOTICE_ADAPTER = Object.freeze({
  id: "worker-http.search.notice-lane@1",
  capabilityReference: NOTICE_SEARCH_CAPABILITY_REFERENCE,
  providerId: NOTICE_SEARCH_PROVIDER_ID,
  route: "GET /search",
  surface: "Universal search",
});
export const SEARCH_FEDERATED_ADAPTER = Object.freeze({
  id: "worker-http.search.federated@1",
  capabilityReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
  providerId: FEDERATED_SEARCH_PROVIDER_ID,
  route: "GET /search",
  surface: "Universal search",
});
// Production collection providers register here; the federator remains the
// sole owner of cross-lens normalization, ranking, deduplication, and coverage.
const PRODUCTION_COLLECTION_FAMILIES = Object.freeze({
  people: "people",
  vendors: "vendors",
  parcels: "parcels",
  community_boards: "community_boards",
  agencies: "agencies",
  committees: "committees",
});
// Collection lenses that are not already represented in the six presentation
// lanes still contribute typed objects to the flat result list. People compose
// into people-organizations; Vendors compose into Contracts.
const EXTRA_RESULT_LANES = Object.freeze(
  Object.keys(PRODUCTION_COLLECTION_FAMILIES).filter((lens) => (
    !LANE_ORDER.includes(lens) && lens !== "people" && lens !== "vendors"
  )),
);

function legalCodeFederatedProvider(env) {
  return Object.freeze({
    async search({ query, limit }) {
      const normalizedQuery = String(query || "").toLocaleLowerCase("en-US");
      const citation = /\d+\s+\d|\d+-/.test(normalizedQuery);
      const { family, documents } = await searchLegalCodeFromD1(env, normalizedQuery.length < 4 && !citation ? "" : query, {
        limit: Math.min(3, limit * 2),
      });
      return {
        candidates: documents.map((document, index) => ({
          document,
          local_score: index + 1,
          match_fields: [{
            field: /\d+\s+\d/.test(normalizedQuery) || /§|\d+-/.test(query) ? "identifier" : "search_text",
            matched_term: query,
            source_observation_ref: document.source_observation_refs[0],
          }],
        })),
        coverage: {
          state: documents.length ? "matched" : "empty",
          indexed_count: family.indexed_count,
          as_of: family.as_of,
          source: family.source,
          method: "bounded_admin_code_citation_and_keyword_v1",
          details: { result_cap: 3, corpus_id: "nyc-administrative-code" },
        },
      };
    },
  });
}

function cleanQuery(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
}

function recallMatchDocument(document, resolved, foldedResolved) {
  return matchNameRecallDocument(document, resolved, {
    matchDocument: matchKeywordDocument,
    foldedResolved,
  });
}

const RULE_PROJECTION_INDEX = buildCityRecordRuleProjectionIndex(rulesDomainObservations);

function exactContractRefs(url) {
  const objectRef = cleanQuery(url.searchParams.get("object_ref"));
  const sourceRef = cleanQuery(url.searchParams.get("source_ref"));
  if (!objectRef && !sourceRef) return null;
  if (
    !/^procurement:[^\s\u0000-\u001f]{4,300}$/.test(objectRef)
    || !/^(?:notice|ocp_award|city_record|passport_public_contracts|passport_public_rfx|checkbook_contracts|checkbook_spending):[^\u0000-\u001f]{1,220}$/.test(sourceRef)
  ) return Object.freeze({ invalid: true });
  return Object.freeze({ objectRef, sourceRef });
}

export function publicSearchResult(record, { ruleIndex = RULE_PROJECTION_INDEX, nowMs = null } = {}) {
  return materializeCityRecordSearchDocument({
    ...record,
    section_name: record?.section_name || record?.section,
    type_of_notice_description: record?.type_of_notice_description || record?.notice_type,
    description: record?.description || record?.snippet,
  }, { ruleIndex, nowMs });
}

async function exactContractDocuments(env, refs) {
  if (!refs || refs.invalid) return [];
  let document = null;
  try {
    document = await exactKeywordDocumentFromD1(
      env?.DB,
      "procurements",
      refs.objectRef,
      refs.sourceRef,
    );
  } catch (error) {
    console.error("exact search read model failed:", String(error?.message || error));
    if (!refs.sourceRef.startsWith("notice:")) return [];
  }
  if (!document && refs.sourceRef.startsWith("notice:") && env?.DB) {
    const requestId = refs.sourceRef.slice("notice:".length);
    const row = await env.DB.prepare("SELECT * FROM notices WHERE request_id = ?")
      .bind(requestId)
      .first();
    if (row) document = publicSearchResult(toRecord(row));
  } else if (!document && refs.sourceRef.startsWith("ocp_award:")) {
    const pin = refs.objectRef.slice("procurement:".length);
    const lookup = await lookupOcpFromD1(env?.DB, { pin });
    if (lookup.status !== "ok") return [];
    document = searchContractAwardDocuments({
      schema_version: 1,
      source: "ocp-recent-contract-awards",
      dataset_id: "qyyg-4tf5",
      table_name: "ocp_recent_contract_awards",
      rows: lookup.rows,
    }, pin, { limit: 10 }).documents
      .find((candidate) => candidate.source_observation_refs.includes(refs.sourceRef)) || null;
  }
  return document?.outcome === "indexed"
    && document.object_ref === refs.objectRef
    && document.source_observation_refs.includes(refs.sourceRef)
    ? [document]
    : [];
}

/** Prefer current City Record objects, then retained awards, then served canonical procurements. */
export function mergeUniversalSearchCandidates({
  cityRecordDocuments = [],
  contractAwardDocuments = [],
  procurementDocuments = [],
  limit = RESULT_LIMIT,
} = {}) {
  const city = Array.isArray(cityRecordDocuments) ? cityRecordDocuments.filter(Boolean) : [];
  const awards = Array.isArray(contractAwardDocuments) ? contractAwardDocuments.filter(Boolean) : [];
  const procurements = Array.isArray(procurementDocuments) ? procurementDocuments.filter(Boolean) : [];
  const ordered = [
    ...city.filter((document) => document.outcome === "indexed"),
    ...awards.filter((document) => document.outcome === "indexed"),
    ...procurements.filter((document) => document.outcome === "indexed"),
    ...city.filter((document) => document.outcome !== "indexed"),
  ];
  const seen = new Set();
  const merged = [];
  for (const document of ordered) {
    const key = `${document.object_type}:${document.object_ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(document);
    if (merged.length >= Math.max(0, Number(limit) || 0)) break;
  }
  return {
    documents: merged,
    candidate_counts: Object.freeze({
      city_record: city.length,
      contract_award: awards.length,
      shared_procurement: procurements.length,
      pre_merge: city.length + awards.length + procurements.length,
      post_merge: merged.length,
    }),
  };
}

/** Preserve the historical array-returning helper for callers without extra family inputs. */
export function mergeUniversalSearchResults(
  cityRecordDocuments = [],
  contractAwardDocuments = [],
  limit = RESULT_LIMIT,
  procurementDocuments = [],
) {
  return mergeUniversalSearchCandidates({
    cityRecordDocuments,
    contractAwardDocuments,
    procurementDocuments,
    limit,
  }).documents;
}

function json(body, status, cors, cacheControl = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function laneEnvelope(id, {
  status,
  count,
  asOf,
  source,
  cards = [],
  coverage = null,
}) {
  return Object.freeze({
    id,
    status,
    count,
    as_of: asOf || null,
    source,
    match_mode: "keyword",
    cards: Object.freeze(cards),
    coverage,
  });
}

function unknownLane(id, source, reason = "source_unavailable") {
  return laneEnvelope(id, {
    status: "unknown",
    count: null,
    asOf: null,
    source,
    coverage: Object.freeze({ reason }),
  });
}

function contractDisplayFields(document) {
  const browse = document?.provenance?.browse_record;
  const contractLike = document?.domain === "contracts"
    || document?.object_type === "procurement"
    || Boolean(browse && (browse.short_title || browse.procurement_id));
  if (!contractLike) return null;
  const raw = typeof document?.title === "string" && document.title
    ? document.title
    : (typeof browse?.short_title === "string" ? browse.short_title : "");
  if (!raw) return null;
  const normalized = normalizeProcurementTitle(raw, {
    pin: browse?.pin || null,
    epin: browse?.epin || null,
    contract_id: browse?.contract_id || null,
    request_id: browse?.request_id || null,
  });
  const badges = connectionBadgesFromRecord(browse || {});
  return {
    raw_title: normalized.raw_title,
    display_title: normalized.display_title,
    identifiers: normalized.identifiers,
    ...(badges ? { connection_badges: badges } : {}),
  };
}

function publicCard(document, evidence, options = {}) {
  const lookups = options?.lookups ?? options ?? null;
  return Object.freeze({
    ...document,
    ...contractDisplayFields(document),
    ...projectContractSizeSignals(document, lookups),
    match_fields: evidence ? Object.freeze([Object.freeze({
      field: evidence.field,
      matched_term: evidence.matched_normalized_term,
      source_observation_ref: evidence.source_identifier,
    })]) : document.match_fields,
    match_evidence: evidence || null,
    keyword_evidence: Object.freeze(evidence ? {
      status: "matched",
      message: null,
    } : {
      status: "unavailable",
      message: "Keyword evidence unavailable for this source",
    }),
  });
}

export function resetContractSizeSignalLookupCacheForTests() {}

const FACILITY_LOOKUP_CACHE = new WeakMap();

async function loadFacilitySearchLookups(env) {
  if (!env || typeof env !== "object") return null;
  if (FACILITY_LOOKUP_CACHE.has(env)) return FACILITY_LOOKUP_CACHE.get(env);
  const pending = (async () => {
    try {
      const document = await readSearchDataJson(env, "/data/facility_search.json");
      if (!document || document.schema !== "cityscroll.facility_search.v1" || !Array.isArray(document.lookups)) return null;
      return document;
    } catch {
      return null;
    }
  })();
  FACILITY_LOOKUP_CACHE.set(env, pending);
  return pending;
}

export function resetFacilitySearchLookupCacheForTests() {}

/** Build request-id keyed lookup maps from the served procurement manifests. */
export function contractSizeSignalLookupsFromArtifacts({
  procurementDocuments = null,
  openSolicitations = null,
} = {}) {
  const subjectDigests = {};
  const digestsByRfpId = {};
  const digestSource = procurementDocuments?.subject_digests
    && typeof procurementDocuments.subject_digests === "object"
    ? procurementDocuments.subject_digests
    : {};
  for (const [noticeId, digest] of Object.entries(digestSource)) {
    if (!digest || typeof digest !== "object" || Array.isArray(digest)) continue;
    const key = String(noticeId || "").trim();
    if (!key) continue;
    subjectDigests[key] = digest;
    const requestId = /^notice:(\d{6,})$/.exec(key)?.[1] || (/^\d{6,}$/.test(key) ? key : null);
    if (requestId) subjectDigests[requestId] = digest;
    const rfpId = String(digest.rfp_id || "").trim();
    if (rfpId) digestsByRfpId[rfpId] = digest;
  }
  const openNotices = {};
  const openRows = Array.isArray(openSolicitations?.notices)
    ? openSolicitations.notices
    : (Array.isArray(openSolicitations) ? openSolicitations : []);
  for (const row of openRows) {
    const id = String(row?.request_id || "").trim();
    if (id && row && typeof row === "object") openNotices[id] = row;
  }
  if (!Object.keys(subjectDigests).length && !Object.keys(openNotices).length) return null;
  return Object.freeze({
    subjectDigests: Object.freeze(subjectDigests),
    digestsByRfpId: Object.freeze(digestsByRfpId),
    openNotices: Object.freeze(openNotices),
  });
}

export async function loadContractSizeSignalLookups(env) {
  if (!env || typeof env !== "object") return null;
  try {
    const [procurementDocuments, openSolicitations] = await Promise.all([
      readSearchDataJson(env, "/data/procurement_documents.json"),
      readSearchDataJson(env, "/data/money_open_solicitations.json"),
    ]);
    return contractSizeSignalLookupsFromArtifacts({ procurementDocuments, openSolicitations });
  } catch {
    return null;
  }
}

const NOTICE_MIRROR_AS_OF_TTL_MS = 60_000;
let noticeMirrorAsOfCache = new WeakMap();

export function resetNoticeMirrorAsOfCacheForTests() {
  noticeMirrorAsOfCache = new WeakMap();
}

export async function noticeMirrorAsOf(db) {
  if (!db || (typeof db !== "object" && typeof db !== "function")) return null;
  const now = Date.now();
  const cached = noticeMirrorAsOfCache.get(db);
  if (cached && now < cached.expiresAt) return cached.value;
  try {
    const row = await db.prepare("SELECT MAX(ingested_at) AS as_of FROM notices").first();
    const value = row?.as_of || null;
    noticeMirrorAsOfCache.set(db, { value, expiresAt: now + NOTICE_MIRROR_AS_OF_TTL_MS });
    return value;
  } catch {
    return null;
  }
}

export function noticeSearchInputFromKeywordResolution(resolved) {
  return {
    termGroups: resolved.retrieval_groups,
    agency: resolved.structured_filters.agency,
    limit: RESULT_LIMIT,
    // The merged lanes count their own documents, so the search needs no total.
    includeTotal: false,
  };
}

async function noticeSearchOcpAwardsFromD1(db, resolved) {
  try {
    const awardLookup = await searchOcpFromD1(db, resolved.raw_query, { limit: RESULT_LIMIT });
    return searchContractAwardDocuments({
      schema_version: 1,
      source: "ocp-recent-contract-awards",
      dataset_id: "qyyg-4tf5",
      table_name: "ocp_recent_contract_awards",
      rows: awardLookup.rows,
    }, resolved.raw_query, { limit: RESULT_LIMIT }).documents;
  } catch (error) {
    console.error("notice-search OCP read model unavailable:", String(error?.message || error));
    return [];
  }
}

async function noticeSearchProcurementsFromD1(env, resolved, ctx = null) {
  try {
    const procurementResult = await searchKeywordFamilyFromD1(
      env.DB,
      "procurements",
      resolved,
      { limit: RESULT_LIMIT * 20, env, ctx },
    );
    return procurementResult.matches
      .map(({ match_evidence: _evidence, ...document }) => document);
  } catch (error) {
    console.error("notice-search procurement read model unavailable:", String(error?.message || error));
    return [];
  }
}

export async function noticeSearchLanes(env, resolved, ctx = null, options = {}) {
  if (!env?.DB) {
    return {
      results: [],
      lanes: Object.fromEntries(Object.entries(D1_LANES).map(([id, config]) => [
        id,
        unknownLane(id, config.source, "notice_mirror_unavailable"),
      ])),
    };
  }

  const foldedResolved = nameRecallFoldedResolved(resolved, resolveKeywordQuery);
  try {
    const noticePromise = executeNoticeSearch(
      workerD1NoticeSearch(env.DB),
      noticeSearchInputFromKeywordResolution(resolved),
    ).then((result) => {
      console.log("notice-search:", JSON.stringify({ route: "search", ...result.retrieval }));
      return result;
    });
    const asOfPromise = noticeMirrorAsOf(env.DB);
    const awardPromise = resolved.alias
      ? Promise.resolve([])
      : noticeSearchOcpAwardsFromD1(env.DB, resolved);
    const procurementPromise = resolved.alias
      ? Promise.resolve([])
      : noticeSearchProcurementsFromD1(env, resolved, ctx);
    const [result, asOf, awardDocuments, procurementDocuments] = await Promise.all([
      noticePromise,
      asOfPromise,
      awardPromise,
      procurementPromise,
    ]);
    const nowMs = Date.now();
    const projected = result.results.map((record) => publicSearchResult(record, { nowMs })).filter(Boolean);
    const cityMatches = projected.map((document) => ({
      document,
      evidence: recallMatchDocument(document, resolved, foldedResolved).evidence,
    })).filter(({ evidence }) => evidence || resolved.alias);
    const noticeMerged = mergeUniversalSearchCandidates({
      cityRecordDocuments: cityMatches.map(({ document }) => document),
      contractAwardDocuments: awardDocuments,
      limit: RESULT_LIMIT,
    });
    const merged = mergeUniversalSearchCandidates({
      cityRecordDocuments: cityMatches.map(({ document }) => document),
      contractAwardDocuments: awardDocuments,
      procurementDocuments,
      limit: RESULT_LIMIT,
    });
    const matched = merged.documents.map((document) => ({
      document,
      evidence: recallMatchDocument(document, resolved, foldedResolved).evidence,
    })).filter(({ evidence }) => evidence || resolved.alias);
    const noticeMatched = noticeMerged.documents.map((document) => ({
      document,
      evidence: recallMatchDocument(document, resolved, foldedResolved).evidence,
    })).filter(({ evidence }) => evidence || resolved.alias);
    console.log("notice-search-documents:", JSON.stringify({
      city_record_document_count: cityMatches.length,
      contract_award_document_count: awardDocuments.length,
      shared_procurement_document_count: procurementDocuments.length,
      pre_merge_candidate_count: merged.candidate_counts.pre_merge,
    }));
    const lanes = {};
    for (const [id, config] of Object.entries(D1_LANES)) {
      const familyMatches = noticeMatched.filter(({ document }) => document.domain === config.domain);
      const cards = familyMatches.slice(0, CARD_LIMIT).map(({ document, evidence }) => (
        publicCard(document, evidence, options)
      ));
      lanes[id] = laneEnvelope(id, {
        status: familyMatches.length ? "matched" : "empty",
        count: familyMatches.length,
        asOf,
        source: config.source,
        cards,
        coverage: Object.freeze({
          bounded: true,
          result_limit: RESULT_LIMIT,
          candidate_count: merged.candidate_counts.post_merge,
          pre_merge_candidate_count: merged.candidate_counts.pre_merge,
          pre_merge_candidate_counts: merged.candidate_counts,
          retrieval_method: result.retrieval.method,
          rows_read: result.retrieval.rows_read,
        }),
      });
    }
    return {
      results: matched.map(({ document, evidence }) => publicCard(document, evidence, options)),
      lanes,
      candidate_counts: merged.candidate_counts,
    };
  } catch (error) {
    console.error("notice-search failed:", String(error?.message || error));
    return {
      results: [],
      lanes: Object.fromEntries(Object.entries(D1_LANES).map(([id, config]) => [
        id,
        unknownLane(id, config.source, "notice_search_failed"),
      ])),
    };
  }
}

async function landSearchLane(resolved, { env, ctx = null, fetchImpl = fetch, now = new Date() } = {}) {
  let family = null;
  try {
    const indexed = await searchKeywordFamilyFromD1(env?.DB, "land", resolved, { limit: 20_000, env, ctx });
    family = indexed.family;
    if (!family) return staticSearchLane("land", resolved, env, ctx);
    family.documents = indexed.matches.length ? indexed.matches.map(({ match_evidence: _evidence, ...document }) => document) : [];
    const result = await searchLandKeywordFamily(family, resolved, {
      fetchImpl,
      now,
      limit: Number(family.indexed_count || family.documents?.length || 0) + 8,
    });
    return laneEnvelope("land", {
      status: result.matches.length ? "matched" : "empty",
      count: result.matches.length,
      asOf: result.freshness.as_of,
      source: result.source,
      cards: result.matches.slice(0, CARD_LIMIT).map((document) => publicCard(
        Object.fromEntries(Object.entries(document).filter(([key]) => key !== "match_evidence")),
        document.match_evidence,
      )),
      coverage: Object.freeze({
        bounded: true,
        source_row_count: family.source_row_count,
        indexed_count: family.indexed_count,
        card_limit: CARD_LIMIT,
        freshness_state: result.freshness.state,
        warehouse_as_of: result.freshness.warehouse_as_of,
        soda_as_of: result.freshness.soda_as_of,
        filled_project_ids: result.freshness.filled_project_ids,
      }),
    });
  } catch (error) {
    console.error("land keyword search failed:", JSON.stringify({
      error: String(error?.message || error),
    }));
    return unknownLane("land", family?.source || "D1 keyword read model", "bounded_family_search_failed");
  }
}

async function staticSearchLane(id, resolved, env, ctx = null) {
  try {
    const indexed = await searchKeywordFamilyFromD1(env?.DB, id, resolved, { limit: 20_000, env, ctx });
    const family = indexed.family;
    if (!family) {
      return laneEnvelope(id, {
        status: "not_covered",
        count: null,
        asOf: null,
        source: "No bounded source configured",
        coverage: Object.freeze({ reason: "bounded_family_index_not_ready" }),
      });
    }
    const matches = indexed.matches;
    return laneEnvelope(id, {
      status: matches.length ? "matched" : "empty",
      count: matches.length,
      asOf: family.as_of,
      source: family.source,
      cards: matches.slice(0, CARD_LIMIT).map((document) => publicCard(
        Object.fromEntries(Object.entries(document).filter(([key]) => key !== "match_evidence")),
        document.match_evidence,
      )),
      coverage: Object.freeze({
        bounded: true,
        source_row_count: family.source_row_count,
        indexed_count: family.indexed_count,
        card_limit: CARD_LIMIT,
      }),
    });
  } catch (error) {
    console.error("D1 keyword search failed:", JSON.stringify({ id, error: String(error?.message || error) }));
    return unknownLane(id, "D1 keyword read model", "bounded_family_search_failed");
  }
}

function keywordFamilyProvider(familyId, env, ctx = null) {
  return Object.freeze({
    async search({ query, limit }) {
      const resolved = resolveKeywordQuery(query);
      const foldedResolved = nameRecallFoldedResolved(resolved, resolveKeywordQuery);
      try {
        const indexed = await searchKeywordFamilyFromD1(
          env?.DB,
          familyId,
          resolved,
          { limit: limit * 20, env, ctx },
        );
        const family = indexed.family;
        if (!family) {
          return {
            candidates: [],
            coverage: {
              state: "not_indexed",
              reason: "bounded_family_index_not_ready",
              indexed_count: null,
              as_of: null,
              source: "No bounded source configured",
              method: "bounded_keyword_family_v1",
            },
          };
        }
        const matches = indexed.matches;
        const complete = Number.isInteger(family.source_row_count)
          && family.source_row_count === family.indexed_count;
        return {
          candidates: matches.map((document, index) => {
            const matched = document.match_evidence
              ? { evidence: document.match_evidence }
              : recallMatchDocument(document, resolved, foldedResolved);
            const evidence = matched.evidence;
            return {
              document,
              local_score: index + 1,
              match_evidence: document.match_evidence || evidence || null,
              match_fields: [{
                field: evidence?.field || "search_text",
                matched_term: evidence?.matched_normalized_term || resolved.raw_query,
                source_observation_ref: evidence?.source_identifier
                  || document.source_observation_refs?.[0],
              }],
            };
          }),
          coverage: {
            state: complete ? (matches.length ? "matched" : "empty") : "partial",
            reason: complete ? null : "bounded_family_index_incomplete",
            indexed_count: family.indexed_count,
            as_of: family.as_of,
            source: family.source,
            method: "bounded_keyword_family_v1",
          },
        };
      } catch (error) {
        console.error("D1 collection search failed:", JSON.stringify({ familyId, error: String(error?.message || error) }));
        return {
          candidates: [],
          coverage: {
            state: "provider_unavailable",
            reason: "bounded_family_search_failed",
            indexed_count: null,
            as_of: null,
            source: "D1 keyword read model",
            method: "bounded_keyword_family_v1",
          },
        };
      }
    },
  });
}

export function consultationSearchProvider(env, ctx = null) {
  return keywordFamilyProvider("consultations", env, ctx);
}

function productionCollectionProviders(env, ctx = null) {
  return Object.freeze(Object.fromEntries(
    Object.entries(PRODUCTION_COLLECTION_FAMILIES).map(([lens, familyId]) => (
      [lens, keywordFamilyProvider(familyId, env, ctx)]
    )),
  ));
}

function noticeFederatedProvider(env, ctx = null) {
  return Object.freeze({
    async search({ query }) {
      const resolved = resolveKeywordQuery(query);
      const response = await noticeSearchLanes(env, resolved, ctx);
      const documents = response.results || [];
      const candidates = documents.map((document, index) => {
        const evidence = document.match_fields?.[0] || {};
        return {
          document,
          local_score: index + 1,
          match_evidence: document.match_evidence || null,
          match_fields: [{
            field: evidence.field || "search_text",
            matched_term: evidence.matched_term || resolved.raw_query,
            source_observation_ref: evidence.source_observation_ref
              || document.source_observation_refs?.[0],
          }],
        };
      });
      const noticeLanes = Object.values(response.lanes || {});
      const available = noticeLanes.length > 0
        && noticeLanes.every((lane) => ["matched", "empty"].includes(lane.status));
      const failed = noticeLanes.find((lane) => lane.status === "unknown");
      const asOf = noticeLanes.map((lane) => lane.as_of).filter(Boolean).sort().at(-1) || null;
      return {
        candidates,
        coverage: {
          state: failed ? "provider_unavailable" : available
            ? (candidates.length ? "matched" : "empty")
            : "not_indexed",
          reason: failed?.coverage?.reason || (!available ? "notice_lanes_not_ready" : null),
          indexed_count: null,
          as_of: asOf,
          source: "City Record and retained contract-award snapshots",
          method: "bounded_notice_search_v1",
          details: {
            candidate_count: response.candidate_counts?.post_merge ?? null,
            pre_merge_candidate_count: response.candidate_counts?.pre_merge ?? null,
            pre_merge_candidate_counts: response.candidate_counts || null,
          },
        },
      };
    },
  });
}

function productionFederatedProviders(env, ctx = null) {
  return Object.freeze({
    ...productionCollectionProviders(env, ctx),
    notices: noticeFederatedProvider(env, ctx),
    land: landFederatedProvider(env, ctx),
    meetings: keywordFamilyProvider("meetings", env, ctx),
    exams: keywordFamilyProvider("exams", env, ctx),
    consultations: consultationSearchProvider(env, ctx),
    legal_code: legalCodeFederatedProvider(env),
  });
}

/** Explicit provider for search.federated@1; all ranking and coverage stay in the federator. */
export function workerFederatedSearch(env, { ctx = null, lenses = null } = {}) {
  return Object.freeze({
    capabilityReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
    providerId: FEDERATED_SEARCH_PROVIDER_ID,
    async execute({ query, limit, scope }) {
      return federateUniversalSearch({
        query,
        // Built per search, so its lenses share one read of the family metadata.
        lenses: lenses ?? productionFederatedProviders(withSharedFamilyMeta(env), ctx),
        limit: limit ?? FEDERATED_SEARCH_LIMITS.defaultResults,
        scope,
      });
    },
  });
}

/** What a page cursor belongs to: the question asked, never the size of the page. */
export function federatedSearchCursorScope({ cursor: _cursor, ...input }) {
  const { query, scope } = validateFederatedSearchInput(input);
  return { query, scope: scope.lenses };
}

/**
 * One page of the same ranked result set. The ranking always covers the largest
 * bounded set, so a page's order never depends on how the pages were cut.
 */
export async function executeFederatedSearchPage(provider, { cursor = null, ...input }) {
  const normalized = validateFederatedSearchInput(input);
  const limit = normalized.limit ?? FEDERATED_SEARCH_LIMITS.defaultResults;
  const cursorScope = federatedSearchCursorScope(input);
  const offset = cursor ? decodeOffsetCursor(cursor, cursorScope) : 0;
  const ranked = await executeFederatedSearch(provider, { ...input, limit: FEDERATED_SEARCH_LIMITS.maximumResults });
  const results = ranked.results.slice(offset, offset + limit);
  const truncated = results.length > 0 && offset + results.length < ranked.results.length;
  return {
    ...ranked,
    results,
    coverage: { ...ranked.coverage, returned_count: results.length },
    pagination: {
      limit,
      offset,
      returned: results.length,
      truncated,
      next_cursor: truncated ? encodeOffsetCursor(cursorScope, offset + results.length) : null,
    },
  };
}

function landFederatedProvider(env, ctx = null) {
  return Object.freeze({
    async search({ query }) {
      const lane = await landSearchLane(resolveKeywordQuery(query), { env, ctx });
      const candidates = (lane.cards || []).map((document, index) => {
        const evidence = document.match_fields?.[0] || {};
        return {
          document,
          local_score: index + 1,
          match_evidence: document.match_evidence || null,
          match_fields: [{
            field: evidence.field || "search_text",
            matched_term: evidence.matched_term || query,
            source_observation_ref: evidence.source_observation_ref
              || document.source_observation_refs?.[0],
          }],
        };
      });
      return {
        candidates,
        coverage: {
          state: ["matched", "empty"].includes(lane.status)
            ? (candidates.length ? "matched" : "empty")
            : lane.status === "unknown" ? "provider_unavailable" : "not_indexed",
          reason: lane.coverage?.reason || null,
          indexed_count: lane.coverage?.indexed_count ?? null,
          as_of: lane.as_of,
          source: lane.source,
          method: "bounded_land_keyword_family_v1",
          details: lane.coverage || {},
        },
      };
    },
  });
}

function federatedCollectionLane(lens, federation, resolved, options = {}) {
  const coverage = federation.coverage.by_lens[lens];
  const matched = federation.results.filter((result) => result.matched_lenses.includes(lens));
  const available = coverage.state === "matched" || coverage.state === "empty";
  return laneEnvelope(lens, {
    status: available
      ? (matched.length ? "matched" : "empty")
      : coverage.state === "provider_unavailable" ? "unknown" : "not_covered",
    count: available ? matched.length : null,
    asOf: coverage.as_of,
    source: coverage.source || "No bounded source configured",
    cards: matched.slice(0, CARD_LIMIT).map((document) => federatedPublicCard(document, options)),
    coverage: Object.freeze({
      bounded: true,
      source_row_count: coverage.indexed_count,
      indexed_count: coverage.indexed_count,
      card_limit: CARD_LIMIT,
      reason: coverage.reason,
      ...(coverage.details || {}),
    }),
  });
}

function federatedPublicCard(document, options = {}) {
  if (document.match_evidence) return publicCard(document, document.match_evidence, options);
  const evidence = document.match_fields?.[0];
  return publicCard(document, evidence ? {
    field: evidence.field,
    matched_normalized_term: evidence.matched_term,
    source_identifier: evidence.source_observation_ref,
    status: "matched",
  } : null, options);
}

function federatedPresentationLane(id, federation, {
  lenses,
  domains,
  source,
}, options = {}) {
  const coverageRows = lenses.map((lens) => federation.coverage.by_lens[lens]);
  const available = coverageRows.every((row) => ["matched", "empty"].includes(row.state));
  const matched = federation.results.filter((result) => (
    domains.includes(result.domain)
      && result.matched_lenses.some((lens) => lenses.includes(lens))
  ));
  return laneEnvelope(id, {
    status: available
      ? (matched.length ? "matched" : "empty")
      : coverageRows.some((row) => row.state === "provider_unavailable") ? "unknown" : "not_covered",
    count: available ? matched.length : null,
    asOf: coverageRows.map((row) => row.as_of).filter(Boolean).sort().at(-1),
    source,
    cards: matched.slice(0, CARD_LIMIT).map((document) => federatedPublicCard(document, options)),
    coverage: Object.freeze({
      bounded: true,
      indexed_count: coverageRows.every((row) => row.indexed_count !== null)
        ? coverageRows.reduce((sum, row) => sum + row.indexed_count, 0)
        : null,
      card_limit: CARD_LIMIT,
      reason: coverageRows.find((row) => row.reason)?.reason || null,
      ...Object.assign({}, ...coverageRows.map((row) => row.details || {})),
    }),
  });
}

function combinedStaticLane(id, source, members) {
  const available = members.filter((lane) => ["matched", "empty"].includes(lane.status));
  const cards = [];
  const seen = new Set();
  for (const card of members.flatMap((lane) => lane.cards || [])) {
    const identities = [card.object_ref, ...(card.provenance?.alias_object_refs || [])].filter(Boolean);
    if (identities.some((identity) => seen.has(identity))) continue;
    identities.forEach((identity) => seen.add(identity));
    cards.push(card);
    if (cards.length >= CARD_LIMIT) break;
  }
  const count = available.length
    ? available.reduce((sum, lane) => sum + lane.count, 0)
    : null;
  const clocks = members.map((lane) => lane.as_of).filter(Boolean).sort();
  const sumCoverageCount = (key) => available.reduce((sum, lane) => {
    const value = lane.coverage?.[key];
    return Number.isInteger(value) ? sum + value : sum;
  }, 0);
  const familyCandidateCoverage = members
    .map((lane) => lane.coverage)
    .find((coverage) => coverage?.pre_merge_candidate_counts);
  return laneEnvelope(id, {
    status: cards.length
      ? "matched"
      : available.length ? "empty" : members.some((lane) => lane.status === "unknown") ? "unknown" : "not_covered",
    count,
    asOf: clocks.at(-1) || null,
    source,
    cards,
    coverage: Object.freeze({
      bounded: true,
      source_row_count: sumCoverageCount("source_row_count"),
      indexed_count: sumCoverageCount("indexed_count"),
      card_limit: CARD_LIMIT,
      ...(familyCandidateCoverage ? {
        candidate_count: familyCandidateCoverage.candidate_count,
        pre_merge_candidate_count: familyCandidateCoverage.pre_merge_candidate_count,
        pre_merge_candidate_counts: familyCandidateCoverage.pre_merge_candidate_counts,
      } : {}),
    }),
  });
}

function flattenedResults(dynamicResults, lanes) {
  const seen = new Set();
  const results = [];
  for (const document of [
    ...(Array.isArray(dynamicResults) ? dynamicResults : []),
    ...[...LANE_ORDER, ...EXTRA_RESULT_LANES].flatMap((id) => lanes[id]?.cards || []),
  ]) {
    const identities = [document?.object_ref, ...(document?.provenance?.alias_object_refs || [])]
      .filter(Boolean).map((identity) => `${document?.object_type}:${identity}`);
    if (!document?.object_ref || identities.some((identity) => seen.has(identity))) continue;
    identities.forEach((identity) => seen.add(identity));
    results.push(document);
    if (results.length >= RESULT_LIMIT) break;
  }
  return results;
}

function universalSearchCoverage(_lanes, results, _dynamicResults, federatedCoverage) {
  return Object.freeze({
    ...federatedCoverage,
    schema: UNIVERSAL_SEARCH_COVERAGE_SCHEMA,
    returned_count: results.length,
  });
}

export async function handleSearch(request, env, {
  ctx = null,
  federatedProvider = null,
} = {}) {
  const useEdgeCache = federatedProvider == null;
  const resolvedProvider = federatedProvider || workerFederatedSearch(env, { ctx });
  const origin = request.headers.get("origin") || "";
  const cors = corsHeaders(origin, env, {
    methods: "GET, OPTIONS",
    headers: "Accept, Content-Type",
  });
  if (!isAllowedRequestOrigin(origin, env)) return json({ ok: false, reason: "origin" }, 403, cors);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405, cors);

  const url = new URL(request.url);
  const exactRefs = exactContractRefs(url);
  if (exactRefs) {
    if (exactRefs.invalid) return json({ ok: false, reason: "invalid-exact-refs" }, 400, cors);
    const results = await exactContractDocuments(env, exactRefs);
    return json({
      schema: "cityscroll.exact_search_response.v1",
      match_mode: "exact_object_ref",
      object_ref: exactRefs.objectRef,
      source_ref: exactRefs.sourceRef,
      results,
    }, 200, cors, "public, max-age=60, stale-while-revalidate=300");
  }
  const query = cleanQuery(url.searchParams.get("q"));
  if (!query) return json({ ok: false, reason: "missing-query" }, 400, cors);
  // A whole-query printed contract number (CT1-071-20258801626) is rewritten to
  // the compact key the index carries before tokenization; the response keeps
  // the original text. No extra lookup: the probe is a pure string transform.
  const printed = probePrintedContractIdentifier(query);
  const printedIdentifier = printed?.form === "printed" ? printed : null;
  const resolved = resolveKeywordQuery(printedIdentifier ? printedIdentifier.key : query);
  const responseQuery = printedIdentifier ? printedIdentifier.input : resolved.raw_query;
  const scopeValues = url.searchParams.getAll("scope")
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  const edgeCache = useEdgeCache && typeof caches !== "undefined" ? caches.default : null;
  let cacheKey = null;
  if (edgeCache) {
    const cacheUrl = new URL("/search", url.origin);
    cacheUrl.searchParams.set("q", responseQuery.toLowerCase());
    if (scopeValues.length) cacheUrl.searchParams.set("scope", [...new Set(scopeValues)].sort().join(","));
    cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      for (const [k, v] of Object.entries(cors)) headers.set(k, v);
      return new Response(cached.body, { status: cached.status, headers });
    }
  }
  const lookupsPromise = loadContractSizeSignalLookups(env);
  const facilityLookupPromise = loadFacilitySearchLookups(env);
  let federation;
  try {
    federation = await executeFederatedSearch(
      resolvedProvider,
      {
        query: resolved.raw_query,
        limit: RESULT_LIMIT,
        ...(scopeValues.length ? { scope: { lenses: scopeValues } } : {}),
      },
    );
  } catch (error) {
    if (error instanceof TypeError) {
      return json({ ok: false, reason: "invalid-request", error: error.message }, 400, cors);
    }
    throw error;
  }
  const lookups = await lookupsPromise;
  const cardOptions = { lookups };
  const peopleLane = federatedCollectionLane("people", federation, resolved, cardOptions);
  const vendorLane = federatedCollectionLane("vendors", federation, resolved, cardOptions);
  const parcelsLane = federatedCollectionLane("parcels", federation, resolved, cardOptions);
  const communityBoardsLane = federatedCollectionLane("community_boards", federation, resolved, cardOptions);
  const agencyLane = federatedCollectionLane("agencies", federation, resolved, cardOptions);
  const committeesLane = federatedCollectionLane("committees", federation, resolved, cardOptions);
  // The Contracts lane and Contracts Browse read the same registered scope, so the
  // front door and the source Browse cannot ask the capability different questions.
  const contractsLane = federatedPresentationLane("contracts", federation, {
    lenses: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.contracts.lenses],
    domains: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.contracts.domains],
    source: FEDERATED_SEARCH_PRESENTATION_SCOPES.contracts.source,
  }, cardOptions);
  const peopleOrganizationsLane = combinedStaticLane(
    "people-organizations",
    "NYC Council people and CityScroll agency profiles",
    [peopleLane, agencyLane],
  );
  const lanes = {
    rules: federatedPresentationLane("rules", federation, {
      lenses: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.rules.lenses],
      domains: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.rules.domains],
      source: FEDERATED_SEARCH_PRESENTATION_SCOPES.rules.source,
    }, cardOptions),
    people: peopleLane,
    vendors: vendorLane,
    community_boards: communityBoardsLane,
    agencies: agencyLane,
    contracts: contractsLane,
    parcels: parcelsLane,
    committees: committeesLane,
    "people-organizations": peopleOrganizationsLane,
    // The client-visible "land" family also displays Property/parcel results
    // (site/search_lens_handoff.mjs groups the zoning and property domains
    // into one family for rendering), so its coverage lane must track both
    // registered scopes' lenses. Tracking only the zoning lens here would let
    // a failed parcels provider silently render as a complete "land" family.
    land: federatedPresentationLane("land", federation, {
      lenses: [
        ...FEDERATED_SEARCH_PRESENTATION_SCOPES.land.lenses,
        ...FEDERATED_SEARCH_PRESENTATION_SCOPES.property.lenses,
      ],
      domains: [
        ...FEDERATED_SEARCH_PRESENTATION_SCOPES.land.domains,
        ...FEDERATED_SEARCH_PRESENTATION_SCOPES.property.domains,
      ],
      source: `${FEDERATED_SEARCH_PRESENTATION_SCOPES.land.source}; ${FEDERATED_SEARCH_PRESENTATION_SCOPES.property.source}`,
    }, cardOptions),
    meetings: federatedPresentationLane("meetings", federation, {
      lenses: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.meetings.lenses],
      domains: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.meetings.domains],
      source: FEDERATED_SEARCH_PRESENTATION_SCOPES.meetings.source,
    }, cardOptions),
    exams: federatedPresentationLane("exams", federation, {
      lenses: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.exams.lenses],
      domains: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.exams.domains],
      source: FEDERATED_SEARCH_PRESENTATION_SCOPES.exams.source,
    }, cardOptions),
    consultations: federatedPresentationLane("consultations", federation, {
      lenses: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.consultations.lenses],
      domains: [...FEDERATED_SEARCH_PRESENTATION_SCOPES.consultations.domains],
      source: FEDERATED_SEARCH_PRESENTATION_SCOPES.consultations.source,
    }, cardOptions),
  };
  const facilityConsumer = await facilityLookupPromise;
  const facilityLookups = facilityConsumer
    ? facilityLookupsForQuery(facilityConsumer, resolved.raw_query)
    : [];
  const facilityByRef = new Map();
  for (const lookup of facilityLookups) {
    if (!facilityByRef.has(lookup.facility_ref)) facilityByRef.set(lookup.facility_ref, lookup);
  }
  const facilityBriefFor = (document) => {
    const refs = document?.provenance?.site_history?.facility_refs;
    if (!Array.isArray(refs)) return null;
    for (const ref of refs) {
      const lookup = facilityByRef.get(ref);
      if (lookup) return Object.freeze({ site_code: lookup.site_code, href: lookup.href, label: lookup.label });
    }
    return null;
  };
  const facilityDocuments = [...facilityByRef.values()].map((lookup) => Object.freeze({
    object_ref: `facility:${lookup.facility_ref}`,
    object_type: "facility",
    domain: "property",
    canonical_href: facilityBriefPath(lookup.site_code),
    title: lookup.label || lookup.site_code,
    summary: "Cited facility history brief",
    search_text: lookup.query,
    source_family: "facility_history",
    source_observation_refs: [`facility:${lookup.facility_ref}`],
    process_role: null,
    classification: {
      method: "facility_search_lookup_v1",
      basis: "exact accepted facility identifier in the verified facility-search projection",
    },
    provenance: {
      producer: "facility_search_consumer_v1",
      facility_ref: lookup.facility_ref,
      site_code: lookup.site_code,
    },
    cited_brief: Object.freeze({ site_code: lookup.site_code, href: lookup.href, label: lookup.label }),
    outcome: "indexed",
    coverage_state: "matched",
    match_fields: [{
      field: "facility_lookup",
      matched_term: lookup.query,
      source_observation_ref: `facility:${lookup.facility_ref}`,
    }],
    match_evidence: {
      field: "facility_lookup",
      matched_normalized_term: lookup.normalized_query,
      source_identifier: `facility:${lookup.facility_ref}`,
      status: "matched",
    },
  }));
  const results = [
    ...facilityDocuments,
    ...federation.results.map((document) => {
      const card = federatedPublicCard(document, cardOptions);
      const cited = facilityBriefFor(card);
      return cited ? Object.freeze({ ...card, cited_brief: cited }) : card;
    }),
  ].slice(0, RESULT_LIMIT);
  const foldedQuery = foldLatinDiacritics(resolved.raw_query);
  const response = json({
    schema: RESPONSE_SCHEMA,
    capability_reference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
    federated: federation,
    query: responseQuery,
    match_mode: resolved.match_mode,
    resolved_term: {
      canonical_tokens: resolved.canonical_tokens,
      structured_filters: resolved.structured_filters,
      alias_receipt: resolved.alias?.receipt || null,
      expansion_tokens: resolved.expansion_tokens,
      expansion_receipt: resolved.expansion?.receipt || null,
      ...(foldedQuery !== resolved.raw_query ? {
        name_recall: {
          receipt: NAME_RECALL_RECEIPT,
          original_query: resolved.raw_query,
          folded_query: foldedQuery,
        },
      } : {}),
      ...(printedIdentifier ? {
        printed_identifier: {
          input: printedIdentifier.input,
          key: printedIdentifier.key,
          display: printedIdentifier.display,
          receipt: printedIdentifier.receipt,
        },
      } : {}),
    },
    lanes: LANE_ORDER.map((id) => lanes[id]),
    facility_lookups: facilityLookups,
    results,
    coverage: universalSearchCoverage(lanes, results, [], federation.coverage),
  }, 200, cors, "public, max-age=60, stale-while-revalidate=300");
  if (edgeCache && cacheKey) {
    // Cloudflare Cache API ignores responses carrying Vary != Accept-Encoding;
    // strip Vary/ACAO on the stored copy and re-apply per-request CORS on hit.
    const cacheHeaders = new Headers(response.headers);
    cacheHeaders.set("Cache-Control", "public, max-age=60, s-maxage=120, stale-while-revalidate=600");
    cacheHeaders.delete("Vary");
    cacheHeaders.delete("Access-Control-Allow-Origin");
    const cacheable = new Response(response.clone().body, { status: response.status, headers: cacheHeaders });
    const putPromise = edgeCache.put(cacheKey, cacheable).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(putPromise);
  }
  return response;
}
