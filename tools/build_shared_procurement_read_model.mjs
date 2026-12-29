#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { contractSearchDocumentToMoneyRow } from "../site/contract_search_bridge.mjs";
import {
  describeCrolAwardPublication,
} from "../site/crol_notice_publication_policy.mjs";
import { attachPassportPublicFields } from "../site/passport_public_fields.mjs";
import {
  applyRetainedContractFamiliesToSpine,
  loadRetainedContractFamilies,
} from "../site/passport_retained_families.mjs";
import { passportActionFields } from "../worker/src/lib/passport_parse.mjs";
import { buildProcurementDigestSnapshot } from "../site/procurement_digest_compile.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { buildSharedProcurementReadModel } from "../site/shared_procurement_read_model.mjs";
import {
  buildSharedProcurementReadModelShardArtifacts,
  combineSharedProcurementReadModel,
} from "../site/procurement_read_model_shards.mjs";
import {
  buildProcurementBrowseQueryArtifacts,
  serializeProcurementBrowseQueryRows,
} from "../site/procurement_browse_query.mjs";
import { buildProcurementBrowsePopulationShardArtifacts } from "../site/procurement_browse_population_shards.mjs";
import {
  buildProcurementBrowseCapabilityIndexArtifacts,
  serializedProcurementBrowseCapabilityShard,
} from "../site/procurement_browse_capability_index.mjs";
import { recordsFromMtaOpportunityFixtures } from "../warehouse/lib/mta_opportunities.mjs";
import { solicitationBudgetFact } from "../warehouse/lib/open_notice_navigator_listing.mjs";
import {
  mtaAnnualContractSourceSystemId,
  mtaCdAwardSourceSystemId,
} from "../worker/src/lib/mta_procurement_source_records.mjs";
import {
  attachCoherenceReceipt,
  sha256Bytes,
  sourceCohortFromBytes,
  sourceModelFingerprint,
} from "./lib/procurement_index_coherence.mjs";
import { noticeSubjectBucketDocuments } from "./lib/notice_subject_release_pins.mjs";
import { moduleSourceFingerprint } from "./lib/module_source_fingerprint.mjs";
import {
  buildCheckReceipt,
  shardNamesOnDisk as shardNamesUnder,
  verifyFromCheckReceipt,
} from "./lib/generated_artifact_check_receipt.mjs";
import { checkNoticeProcurementSubjectsLookup } from "../site/notice_subject_projection.mjs";
import { readHydratedInput } from "./lib/procurement_release_input.mjs";

const SPINE = new URL("../site/data/procurement_spine_sources.json", import.meta.url);
const RETAINED_FAMILIES = new URL("../site/data/passport_sources/retained_contract_families.json", import.meta.url);
const LIVE_NATIVE_PROCUREMENT = new URL("../site/data/authority_native_procurement.json", import.meta.url);
const MTA_FIXTURES = new URL("../warehouse/fixtures/authority-native-procurement/mta-opportunities.v1.json", import.meta.url);
const activeNativeProcurementUrl = () => (existsSync(LIVE_NATIVE_PROCUREMENT) ? LIVE_NATIVE_PROCUREMENT : MTA_FIXTURES);
const AWARDS = new URL("../site/data/ocp_awards_warehouse_lookup.json", import.meta.url);
const MTA_SOURCES = new URL("../site/data/mta_procurement_sources.json", import.meta.url);
const ANALYTICS_REGISTERED = new URL("../site/data/analytics_registered_contracts.json", import.meta.url);
const ANALYTICS_PAYMENTS = new URL("../site/data/analytics_payments.json", import.meta.url);
const ROOT = new URL("../", import.meta.url);

// Output locations for one checkout. The default is this repository. A
// derived-only run can point them at a disposable tree; the Git rebuild never does.
function artifactPaths(root) {
  return {
    root,
    modelOut: new URL("site/data/shared_procurement_read_model.json", root),
    modelShardDir: new URL("site/data/shared_procurement_read_model/", root),
    noticeSubjectsOut: new URL("site/data/notice_procurement_subjects_lookup.json", root),
    noticeSubjectBucketDir: new URL("site/data/notice_procurement_subjects/", root),
    browseOut: new URL("site/data/procurement_browse_rows.json", root),
    browseQueryOut: new URL("site/data/procurement_browse_query.json", root),
    browseQueryRowsOut: new URL("site/data/procurement_browse_query_rows.json", root),
    browseQueryShardDir: new URL("site/data/procurement_browse_rows/", root),
    browsePopulationShardDir: new URL("site/data/procurement_browse_rows_population/", root),
    browseCapabilityOut: new URL("site/data/procurement_browse_capability.json", root),
    browseCapabilityShardDir: new URL("site/data/procurement_browse_capability/", root),
    digestOut: new URL("site/data/procurement_digest_snapshot.json", root),
  };
}

const DEFAULT_PATHS = artifactPaths(ROOT);
const MODEL_OUT = DEFAULT_PATHS.modelOut;
const MODEL_SHARD_DIR = DEFAULT_PATHS.modelShardDir;
const NOTICE_SUBJECTS_OUT = DEFAULT_PATHS.noticeSubjectsOut;
const NOTICE_SUBJECT_BUCKET_DIR = DEFAULT_PATHS.noticeSubjectBucketDir;
const BROWSE_OUT = DEFAULT_PATHS.browseOut;
const BROWSE_QUERY_OUT = DEFAULT_PATHS.browseQueryOut;
const BROWSE_QUERY_ROWS_OUT = DEFAULT_PATHS.browseQueryRowsOut;
const BROWSE_QUERY_SHARD_DIR = DEFAULT_PATHS.browseQueryShardDir;
const BROWSE_POPULATION_SHARD_DIR = DEFAULT_PATHS.browsePopulationShardDir;
const BROWSE_CAPABILITY_OUT = DEFAULT_PATHS.browseCapabilityOut;
const BROWSE_CAPABILITY_SHARD_DIR = DEFAULT_PATHS.browseCapabilityShardDir;
const DIGEST_OUT = DEFAULT_PATHS.digestOut;

function rootUrlFromDir(rootDir) {
  if (rootDir instanceof URL) {
    return new URL(rootDir.href.endsWith("/") ? rootDir.href : `${rootDir.href}/`);
  }
  const absolute = resolve(rootDir);
  return pathToFileURL(absolute.endsWith("/") ? absolute : `${absolute}/`);
}
// Ephemeral, never committed: written beside the artifacts by a build so the
// immediately following --check can verify them without a second full build.
const CHECK_RECEIPT = new URL("../.artifacts/procurement-read-model-check.json", import.meta.url);
const GENERATOR = "tools/build_shared_procurement_read_model.mjs";
const INPUTS = [SPINE, RETAINED_FAMILIES, AWARDS, MTA_FIXTURES, MTA_SOURCES, ANALYTICS_REGISTERED, ANALYTICS_PAYMENTS];

function analyticalMaterialization(manifest, baseUrl) {
  const rows = [];
  for (const descriptor of (manifest?.shards || [])) {
    try {
      const shard = JSON.parse(readFileSync(new URL(descriptor.path, baseUrl), "utf8"));
      if (Array.isArray(shard?.rows)) rows.push(...shard.rows);
    } catch { /* missing shard keeps this materialization unavailable */ }
  }
  return {
    status: manifest ? "available" : "unavailable",
    snapshot_date: manifest?.snapshot_date || null,
    generated_at: manifest?.generated_at || null,
    rows,
  };
}

function norm(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function record(sourceSystem, sourceSystemId, row, ingestedAt, sourceReceiptRef = null) {
  const serialized = JSON.stringify(row);
  return {
    source_system: sourceSystem,
    source_system_id: sourceSystemId,
    content_hash: `materialized:${sourceSystemId}`,
    normalized_snapshot: serialized,
    raw_snapshot: serialized,
    ingested_at: ingestedAt,
    ...(sourceReceiptRef ? { source_receipt_ref: sourceReceiptRef } : {}),
  };
}

function mtaRecord(sourceSystem, row, generatedAt) {
  const normalized = row?.normalized_snapshot || row?.normalized_row || row;
  const raw = row?.raw_snapshot || row?.raw_row || normalized;
  const sourceSystemId = sourceSystem === "mta_annual_contracts"
    ? mtaAnnualContractSourceSystemId(normalized)
    : sourceSystem === "mta_cd_awards"
      ? mtaCdAwardSourceSystemId(normalized)
      : row?.source_record_id || row?.transaction_number || row?.contract_number || null;
  if (!sourceSystemId || !normalized || !raw) return null;
  return {
    source_system: sourceSystem,
    source_system_id: String(sourceSystemId),
    content_hash: row?.content_hash || `materialized:${sourceSystemId}`,
    normalized_snapshot: JSON.stringify(normalized),
    raw_snapshot: JSON.stringify(raw),
    ingested_at: row?.retrieved_at || generatedAt || null,
  };
}

function checkbookRecord(row, generatedAt) {
  const snapshot = {
    id: row.contract_id || row.prime_contract_id,
    contract_id: row.contract_id || row.prime_contract_id,
    // Keep the publisher's contract facts under their source names. These
    // fields are already normalized by the Checkbook collector; dropping
    // them here makes the detail and search projections reconstruct meaning
    // from a generic contract id.
    purpose: row.purpose || null,
    award_method: row.award_method || null,
    document_code: row.document_code || null,
    contract_type: row.contract_type || null,
    contract_version: row.contract_version || null,
    parent_contract_id: row.parent_contract_id || null,
    source_fiscal_years: Array.isArray(row.source_fiscal_years) ? row.source_fiscal_years : [],
    date_ownership: row.date_ownership || null,
    pin: row.pin,
    title: row.purpose || row.title || null,
    vendor: row.prime_vendor,
    agency: row.agency,
    status: row.status,
    current: row.current,
    original: row.original,
    spent: row.spent,
    start: row.start,
    end: row.end,
    registration_date: row.registration_date || row.registered || null,
    registered: row.registered,
    received: row.received,
    selection_bucket: row.selection_bucket,
  };
  const id = [
    "contract",
    String(snapshot.status || "contracts").toLowerCase(),
    snapshot.id || "no-contract-id",
    String(snapshot.vendor || "no-vendor").toUpperCase(),
    "prime-vendor",
    snapshot.received || snapshot.registered || snapshot.start || snapshot.end || "nodate",
  ].join(":");
  return record("checkbook_contracts", id, snapshot, generatedAt);
}

function checkbookNychaRecord(row, generatedAt) {
  const snapshot = {
    ...row,
    id: row.contract_id || row.id,
    contract_id: row.contract_id || row.id,
    vendor: row.vendor || row.source_vendor_name,
    agency: row.agency || row.source_agency_label,
    current: row.current ?? row.amount?.value ?? null,
    original: row.original ?? null,
    start: row.start || row.relevant_dates?.start_date || null,
    end: row.end || row.relevant_dates?.end_date || null,
    official_url: row.official_url || row.source_url || null,
  };
  const id = `contract:${snapshot.id}:${snapshot.record_type || "Agreement"}`;
  return record("checkbook_nycha_contracts", id, snapshot, row.retrieval_timestamp || generatedAt);
}

function passportRecord(row, generatedAt) {
  const epin = norm(row.epin_norm || row.epin);
  const snapshot = attachPassportPublicFields({
    ...row,
    epin_norm: epin,
    ...passportActionFields({ ...row, epin_norm: epin }),
  }, row);
  return record(
    "passport_public_contracts",
    `contract:${epin}:${String(row.ctr_id || epin).trim()}`,
    snapshot,
    generatedAt,
  );
}

function withSolicitationBudget(row, rfpId, options) {
  const existing = row?.fields?.budget;
  if (existing && existing.meaning === "solicitation_budget") return row;
  let estimated;
  if (Object.hasOwn(row, "estimated_procurement_value")) {
    estimated = row.estimated_procurement_value;
  } else if (options?.solicitationBudgetsByRfpId && Object.hasOwn(options.solicitationBudgetsByRfpId, rfpId)) {
    estimated = options.solicitationBudgetsByRfpId[rfpId];
  } else {
    return row;
  }
  const fields = row.fields && typeof row.fields === "object" ? row.fields : {};
  return {
    ...row,
    fields: {
      ...fields,
      budget: solicitationBudgetFact(estimated),
    },
  };
}

function passportRfxRecord(row, generatedAt, sourceReceiptRef = null, options = {}) {
  const epin = norm(row.epin_norm || row.epin);
  const rfpId = String(row.rfp_id || epin || "no-publisher-id").trim();
  return record(
    "passport_public_rfx",
    `rfx:${epin || "no-epin"}:${rfpId}`,
    { ...withSolicitationBudget(row, rfpId, options), epin_norm: epin },
    generatedAt,
    sourceReceiptRef,
  );
}

function cityRecord(row, generatedAt) {
  return record("city_record", String(row.request_id), row, generatedAt);
}

export function procurementSourceRecordsFromMaterializations(spine, awards, nativeFixtures = null, mta = null, options = {}) {
  const generatedAt = spine?.generated_at || spine?.observed_on || null;
  const checkbookRows = Array.isArray(spine?.rows?.checkbook_contracts)
    ? spine.rows.checkbook_contracts.filter((row) => (
      row.selection_bucket === "new_unique"
      || row.selection_bucket === "passport_only"
      || row.selection_bucket === "passport_and_city_record"
    )) : [];
  const selectedPins = new Set(checkbookRows.map((row) => norm(row.pin)).filter(Boolean));
  // PASSPort Public is the publisher-backed contract corpus advertised by the
  // contracts search lane. Keep every row with its stable contract identity in
  // the served model; the rolling CROL predicate is only the publication rule
  // for notice-shaped rows, not a coverage filter for canonical contracts.
  // Retained families fill award-corroboration gaps (bases, siblings, AHA) and
  // newer dated observations without inventing amounts. Callers that already
  // merged (or that supply a fixture spine) pass retainedFamilies: null/omit.
  const retained = options.retainedFamilies || null;
  const passportRows = retained
    ? applyRetainedContractFamiliesToSpine(spine, retained).spine.rows.passport_contracts
    : (Array.isArray(spine?.rows?.passport_contracts) ? spine.rows.passport_contracts : []);
  const passportRfxRows = Array.isArray(spine?.rows?.passport_rfx)
    ? spine.rows.passport_rfx
    : [];
  for (const row of passportRows) {
    const pin = norm(row.epin_norm || row.epin);
    if (pin) selectedPins.add(pin);
  }
  const awardRows = (Array.isArray(awards?.rows) ? awards.rows : [])
    .filter((row) => selectedPins.has(norm(row.pin)) && row.request_id);
  const nativeRecords = recordsFromMtaOpportunityFixtures(nativeFixtures || {});
  const mtaGeneratedAt = mta?.generated_at || generatedAt;
  const mtaAnnual = (Array.isArray(mta?.annual_contracts) ? mta.annual_contracts : [])
    .map((row) => mtaRecord("mta_annual_contracts", row, mtaGeneratedAt))
    .filter(Boolean);
  const mtaAwards = (Array.isArray(mta?.cd_awards) ? mta.cd_awards : [])
    .map((row) => mtaRecord("mta_cd_awards", row, mtaGeneratedAt))
    .filter(Boolean);
  return [
    ...(Array.isArray(spine?.rows?.checkbook_nycha_contracts)
      ? spine.rows.checkbook_nycha_contracts.map((row) => checkbookNychaRecord(row, generatedAt)) : []),
    ...checkbookRows.map((row) => checkbookRecord(row, generatedAt)),
    ...passportRows.map((row) => passportRecord(row, generatedAt)),
    ...passportRfxRows.map((row) => passportRfxRecord(
      row,
      generatedAt,
      spine?.receipts?.passport_join || spine?.receipts?.population_pull || null,
      options,
    )),
    ...awardRows.map((row) => cityRecord(row, awards?.materialized_at || generatedAt)),
    ...nativeRecords,
    ...mtaAnnual,
    ...mtaAwards,
  ];
}

/**
 * When each source was last read. The model is rebuilt far more often than some of its
 * sources are read, so the build time is not the date of the records.
 */
export function procurementSourceReadDates({ spine, awards, mta, nativeFixtures, analyticsPayments } = {}) {
  const spineSources = spine?.sources || {};
  const native = (system) => (nativeFixtures?.fixtures || [])
    .filter((row) => row?.source_system === system).map((row) => row.retrieved_at)
    .reduce((oldest, at) => (at && (!oldest || at < oldest) ? at : oldest), null);
  const readAt = {
    checkbook_contracts: spineSources.checkbook_contracts?.pulled_at,
    // The payments shown on a contract are looked up in the payments file, not in
    // the spine's own sample of payment rows.
    checkbook_spending: analyticsPayments?.snapshot_date || analyticsPayments?.generated_at || spineSources.checkbook_spending?.pulled_at,
    checkbook_nycha_contracts: spineSources.checkbook_nycha_contracts?.retrieved_at,
    passport_public_contracts: spineSources.passport_contracts?.population?.pulled_on,
    passport_public_rfx: spineSources.passport_rfx?.population?.pulled_on || spineSources.passport_contracts?.population?.pulled_on,
    city_record: awards?.source_snapshot?.snapshot_date || awards?.materialized_at,
    mta_annual_contracts: mta?.retrieval?.annual_contracts,
    mta_cd_awards: spineSources.mta_cd_awards?.retrieved_at || mta?.retrieval?.cd_awards,
    nys_contract_reporter: native("nys_contract_reporter"),
    mta_current_opportunities: native("mta_current_opportunities"),
    mta_bid_results: native("mta_bid_results"),
  };
  return Object.fromEntries(Object.entries(readAt).filter(([, at]) => at)
    .map(([source, at]) => [source, { status: "available", generated_at: at }]));
}

/**
 * The awards each refresh reads from the MTA's page, kept with the other
 * refreshed rows, then any award in the tracked file that they do not hold.
 */
function withRefreshedMtaAwards(mta, spine) {
  const read = spine?.rows?.mta_cd_awards;
  if (!read?.length) return mta;
  const held = new Set(read.map((row) => row.source_record_id));
  return { ...mta, cd_awards: [...read, ...(mta?.cd_awards || []).filter((row) => !held.has(row.source_record_id))] };
}

export function buildProcurementArtifacts(spine, awards, options = {}) {
  const nativeFixtures = options.nativeFixtures ?? (
    Array.isArray(spine?.rows?.passport_contracts) && spine.rows.passport_contracts.length
      ? JSON.parse(readFileSync(activeNativeProcurementUrl(), "utf8"))
      : { fixtures: [] }
  );
  // Apply retained families only for real spine populations. Empty fixture
  // spines used by coherence/unit tests must stay empty (selected_row_count 0).
  const retainedFamilies = Object.hasOwn(options, "retainedFamilies")
    ? options.retainedFamilies
    : (Array.isArray(spine?.rows?.passport_contracts) && spine.rows.passport_contracts.length > 0
      ? loadRetainedContractFamilies()
      : null);
  const materializationSpine = retainedFamilies
    ? applyRetainedContractFamiliesToSpine(spine, retainedFamilies).spine
    : spine;
  const sourceRecords = procurementSourceRecordsFromMaterializations(
    materializationSpine,
    awards,
    nativeFixtures,
    withRefreshedMtaAwards(options.mtaSources, spine),
    { retainedFamilies: null },
  );
  const publication = describeCrolAwardPublication({
    now: spine?.generated_at || null,
    selected: sourceRecords.length,
    census: {
      passport_contracts: Array.isArray(materializationSpine?.rows?.passport_contracts)
        ? materializationSpine.rows.passport_contracts.length
        : 0,
      checkbook_contracts: Array.isArray(spine?.rows?.checkbook_contracts) ? spine.rows.checkbook_contracts.length : 0,
      checkbook_nycha_contracts: Array.isArray(spine?.rows?.checkbook_nycha_contracts) ? spine.rows.checkbook_nycha_contracts.length : 0,
    },
  });
  const checkbookLookupRows = Array.isArray(spine?.rows?.checkbook_contracts)
    ? spine.rows.checkbook_contracts
    : [];
  const unsigned = {
    ...buildSharedProcurementReadModel({
      sourceRecords,
      sourceStatus: procurementSourceReadDates({ spine, awards, mta: options.mtaSources, nativeFixtures, analyticsPayments: options.analyticsPayments }),
      checkbookLookupRows,
      generatedAt: spine?.generated_at || null,
      now: spine?.generated_at || null,
      lookupMaterializations: {
        ...options.lookupMaterializations,
        analytics_registered_contracts: options.analyticsRegistered,
        analytics_payments: options.analyticsPayments,
      },
      lookupAsOf: spine?.generated_at || null,
    }),
    publication,
  };
  const corpus = buildProcurementSearchDocuments(unsigned);
  const spineBytes = options.spineBytes || Buffer.from(JSON.stringify(spine));
  const awardsBytes = options.awardsBytes || Buffer.from(JSON.stringify(awards));
  const mtaBytes = options.mtaBytes || (options.mtaSources ? Buffer.from(JSON.stringify(options.mtaSources)) : null);
  const cohort = sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes });
  const fingerprint = options.sourceModelFingerprint || cohort?.source_model_fingerprint || sourceModelFingerprint({
    spineBytes,
    awardsBytes,
    mtaBytes,
  });
  const model = attachCoherenceReceipt(cohort ? { ...unsigned, source_cohort: cohort } : unsigned, {
    sourceModelFingerprint: fingerprint,
    advertisedRefs: corpus.documents.map((document) => document.object_ref),
    selectedRowCount: sourceRecords.length,
  });
  const browse = browseRowsFromCorpus(model, corpus, publication);
  const digest = buildProcurementDigestSnapshot(model);
  return { model, browse, digest };
}

function browseRowsFromCorpus(model, corpus, publication) {
  return {
    schema: "cityscroll.procurement_browse_rows.v1",
    generated_at: model.generated_at,
    source_model_schema: model.schema,
    row_count: corpus.documents.length,
    coverage: corpus.coverage,
    publication,
    rows: corpus.documents.map(contractSearchDocumentToMoneyRow).filter(Boolean).map((row) => {
      const { search_document: _searchDocument, ...publicRow } = row;
      return publicRow;
    }),
  };
}

/**
 * The derived artifacts of an already-built model: everything the build
 * writes except the model and its shards. This is the half of the build a
 * hydrated release group still needs, because the Browse rows, the Contracts
 * capability index, the notice-subject buckets and the digest are derived
 * from the model rather than carried by the group.
 */
export function deriveFromModel(model) {
  const corpus = buildProcurementSearchDocuments(model);
  return {
    browse: browseRowsFromCorpus(model, corpus, model.publication),
    digest: buildProcurementDigestSnapshot(model),
  };
}

function serialized(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function shardPath(descriptor, paths = DEFAULT_PATHS) {
  return new URL(`site/data/${descriptor.path}`, paths.root);
}

function shardNamesOnDisk(dir) {
  return shardNamesUnder(fileURLToPath(dir));
}

/**
 * One family of emitted files: its serialized contents plus, for a sharded
 * family, the shard directory whose surplus files are pruned on a write and
 * reported as stale on a check.
 */
function shardedModelGroup(model) {
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  return {
    artifactLabel: "stale procurement artifact",
    shardLabel: "stale procurement shard",
    shardDir: MODEL_SHARD_DIR,
    expectedNames: new Set(artifacts.manifest.shards.map((descriptor) => descriptor.path.split("/").at(-1))),
    outputs: [
      [MODEL_OUT, serialized(artifacts.manifest)],
      [NOTICE_SUBJECTS_OUT, serialized(artifacts.noticeSubjects)],
      ...artifacts.manifest.shards.map((descriptor, index) => [
        shardPath(descriptor),
        serialized(artifacts.shards[index]),
      ]),
    ],
  };
}

// The same notice-to-contract relation as the lookup above, split into small
// buckets so a Worker answering one notice reads one bucket, not the whole file.
// Serialization lives in one module so publication digests match these bytes.
function noticeSubjectBucketGroup(model, paths = DEFAULT_PATHS) {
  const documents = noticeSubjectBucketDocuments(model);
  return {
    artifactLabel: "stale notice procurement subjects bucket",
    shardLabel: "stale notice procurement subjects bucket",
    shardDir: paths.noticeSubjectBucketDir,
    expectedNames: new Set(documents.map((document) => document.path.split("/").at(-1))),
    outputs: documents.map((document) => [new URL(document.path, paths.root), document.body]),
  };
}

function browsePopulationShardPath(descriptor, paths = DEFAULT_PATHS) {
  return new URL(`site/data/${descriptor.path}`, paths.root);
}

// The Browse population is written as a small index plus bounded row shards.
// A single document holding every row grows with the population, and a source
// refresh had taken it past the size Cloudflare Pages will accept for one file.
function browsePopulationGroup(browse, paths = DEFAULT_PATHS) {
  const artifacts = buildProcurementBrowsePopulationShardArtifacts(browse);
  return {
    artifactLabel: "stale procurement artifact",
    shardLabel: "stale procurement browse population shard",
    shardDir: paths.browsePopulationShardDir,
    expectedNames: new Set(artifacts.manifest.shards.map((descriptor) => descriptor.path.split("/").at(-1))),
    outputs: [
      [paths.browseOut, serialized(artifacts.manifest)],
      ...artifacts.manifest.shards.map((descriptor, index) => [
        browsePopulationShardPath(descriptor, paths),
        serialized(artifacts.shards[index]),
      ]),
    ],
  };
}

function browseCapabilityShardPath(descriptor, paths = DEFAULT_PATHS) {
  return new URL(`site/data/${descriptor.path}`, paths.root);
}

// The pre-shaped read model behind the public Contracts browse capability. The
// detail family answers one object at a time, so a browse that reads it has to
// read the whole population to count matches. This family publishes the shape a
// browse needs instead: a compact filter tier it scans whole, and bounded
// detail shards from which it reads only the page it returns.
function browseCapabilityGroup(model, paths = DEFAULT_PATHS) {
  const artifacts = buildProcurementBrowseCapabilityIndexArtifacts(model);
  const shardNames = [...artifacts.manifest.filter_shards, ...artifacts.manifest.detail_shards]
    .map((descriptor) => descriptor.path.split("/").at(-1));
  return {
    artifactLabel: "stale Contracts browse capability artifact",
    shardLabel: "stale Contracts browse capability shard",
    shardDir: paths.browseCapabilityShardDir,
    expectedNames: new Set(shardNames),
    outputs: [
      [paths.browseCapabilityOut, serialized(artifacts.manifest)],
      ...artifacts.manifest.filter_shards.map((descriptor, index) => [
        browseCapabilityShardPath(descriptor, paths),
        serializedProcurementBrowseCapabilityShard(artifacts.filterShards[index]),
      ]),
      ...artifacts.manifest.detail_shards.map((descriptor, index) => [
        browseCapabilityShardPath(descriptor, paths),
        serializedProcurementBrowseCapabilityShard(artifacts.detailShards[index]),
      ]),
    ],
  };
}

function browseQueryShardPath(descriptor, paths = DEFAULT_PATHS) {
  return new URL(`site/data/${descriptor.path}`, paths.root);
}

function browseQueryGroup(browse, sourceModelFingerprint, paths = DEFAULT_PATHS) {
  const artifacts = buildProcurementBrowseQueryArtifacts({
    ...browse,
    source_model_fingerprint: sourceModelFingerprint,
  });
  return {
    artifactLabel: "stale procurement browse query artifact",
    shardLabel: "stale procurement browse query shard",
    shardDir: paths.browseQueryShardDir,
    expectedNames: new Set(artifacts.manifest.shards.map((descriptor) => descriptor.path.split("/").at(-1))),
    outputs: [
      [paths.browseQueryOut, `${JSON.stringify(artifacts.manifest)}\n`],
      [paths.browseQueryRowsOut, serializeProcurementBrowseQueryRows(artifacts.queryRowsArtifact)],
      ...artifacts.manifest.shards.map((descriptor, index) => [
        browseQueryShardPath(descriptor, paths),
        serialized(artifacts.shards[index]),
      ]),
    ],
  };
}

function writeGroups(groups) {
  for (const group of groups) {
    if (group.shardDir) {
      // determinism-lint: allow write derived procurement outputs are emitted only after --check returns
      mkdirSync(group.shardDir, { recursive: true });
      for (const name of shardNamesOnDisk(group.shardDir)) {
        // determinism-lint: allow write derived procurement outputs are emitted only after --check returns
        if (!group.expectedNames.has(name)) rmSync(new URL(name, group.shardDir));
      }
    }
    for (const [outputPath, content] of group.outputs) {
      // determinism-lint: allow write derived procurement outputs are emitted only after --check returns
      mkdirSync(dirname(fileURLToPath(outputPath)), { recursive: true });
      // determinism-lint: allow write derived procurement outputs are emitted only after --check returns
      writeFileSync(outputPath, content);
    }
  }
}

function checkGroups(groups) {
  let current = true;
  for (const group of groups) {
    for (const [path, content] of group.outputs) {
      if (readFileSync(path, "utf8") !== content) {
        console.error(`${group.artifactLabel}: ${fileURLToPath(path)}`);
        current = false;
      }
    }
    if (!group.shardDir) continue;
    for (const name of shardNamesOnDisk(group.shardDir)) {
      if (!group.expectedNames.has(name)) {
        console.error(`${group.shardLabel}: ${fileURLToPath(new URL(name, group.shardDir))}`);
        current = false;
      }
    }
  }
  return current;
}

function checkNoticeSubjectsProjection(model, paths = DEFAULT_PATHS) {
  let lookup;
  try {
    lookup = JSON.parse(readFileSync(paths.noticeSubjectsOut, "utf8"));
  } catch {
    console.error("stale procurement artifact: notice procurement subjects lookup is missing");
    return false;
  }
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  const result = checkNoticeProcurementSubjectsLookup(lookup, {
    expectedSourceModelFingerprint: model?.coherence_receipt?.source_model_fingerprint || null,
    expectedGeneratedAt: model?.generated_at || null,
    rebuildFromRows: model?.rows || [],
    manifestDescriptor: artifacts.manifest.notice_procurement_subjects,
  });
  if (result.ok) return true;
  for (const item of result.findings) {
    console.error(`stale notice procurement subjects projection: ${item.code}: ${item.message}`);
  }
  return false;
}

function repoRelative(url) {
  return relative(fileURLToPath(ROOT), fileURLToPath(url)).replaceAll("\\", "/");
}

function generatorFingerprint() {
  return moduleSourceFingerprint(fileURLToPath(import.meta.url), fileURLToPath(ROOT)).fingerprint;
}

function inputDigests() {
  const inputs = [SPINE, RETAINED_FAMILIES, AWARDS, activeNativeProcurementUrl(), MTA_SOURCES, ANALYTICS_REGISTERED, ANALYTICS_PAYMENTS];
  return Object.fromEntries(inputs.map((url) => [repoRelative(url), sha256Bytes(readFileSync(url))]));
}


function receiptGroups(groups) {
  return groups.map((group) => ({
    artifactLabel: group.artifactLabel,
    shardLabel: group.shardLabel,
    shardDir: group.shardDir ? repoRelative(group.shardDir) : null,
    expectedNames: group.expectedNames,
    outputs: group.outputs.map(([path, content]) => [repoRelative(path), content]),
  }));
}

/**
 * Record what this build wrote, and the exact inputs and generator source it
 * wrote them from, so the --check that immediately follows can make the same
 * assertion a second full build would make.
 */
function writeCheckReceipt(model, groups) {
  const receipt = buildCheckReceipt({
    generator: GENERATOR,
    generatedAt: model.generated_at || null,
    rowCount: model.rows.length,
    generatorFingerprint: generatorFingerprint(),
    inputs: inputDigests(),
    groups: receiptGroups(groups),
  });
  // determinism-lint: allow write the check receipt is recorded only by the full build, not by --check
  mkdirSync(new URL("./", CHECK_RECEIPT), { recursive: true });
  // determinism-lint: allow write the check receipt is recorded only by the full build, not by --check
  writeFileSync(CHECK_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
}

/**
 * Verify the emitted artifacts from the recorded digests. Returns null when the
 * receipt cannot stand in for a rebuild — absent, from another generator
 * revision, or from different inputs — so the caller falls back to the full
 * build-and-compare path and the failure semantics stay identical.
 */
function checkFromReceipt() {
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(CHECK_RECEIPT, "utf8"));
  } catch {
    return null;
  }
  const verified = verifyFromCheckReceipt({
    receipt,
    root: fileURLToPath(ROOT),
    generator: GENERATOR,
    generatorFingerprint: generatorFingerprint(),
    inputs: inputDigests(),
  });
  if (!verified) return null;
  for (const message of verified.stale) console.error(message);
  return verified;
}

/** The model reassembled from the hydrated manifest and shards on disk. */
function loadHydratedModel(paths = DEFAULT_PATHS) {
  const manifest = JSON.parse(readFileSync(paths.modelOut, "utf8"));
  const shards = (manifest.shards || []).map((descriptor) => JSON.parse(readFileSync(shardPath(descriptor, paths), "utf8")));
  return combineSharedProcurementReadModel(manifest, shards);
}

/**
 * Derive from a hydrated release group instead of rebuilding the model from
 * the committed inputs. The model, its shards and the award links are the
 * group's bytes and are never rewritten here; what is derived from them is.
 */
function deriveFromHydratedGroup(receipt, paths = DEFAULT_PATHS, { check = false } = {}) {
  const model = loadHydratedModel(paths);
  const { browse, digest } = deriveFromModel(model);
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  const groups = [
    {
      artifactLabel: "stale procurement artifact",
      shardLabel: null,
      shardDir: null,
      expectedNames: null,
      outputs: [[paths.noticeSubjectsOut, serialized(artifacts.noticeSubjects)]],
    },
    noticeSubjectBucketGroup(model, paths),
    browseCapabilityGroup(model, paths),
    browseQueryGroup(browse, model.coherence_receipt.source_model_fingerprint, paths),
    browsePopulationGroup(browse, paths),
    {
      artifactLabel: "stale procurement artifact",
      shardLabel: null,
      shardDir: null,
      expectedNames: null,
      outputs: [[paths.digestOut, serialized(digest)]],
    },
  ];
  if (check) {
    const current = checkGroups(groups) && checkNoticeSubjectsProjection(model, paths);
    if (current) console.log(`procurement artifacts current for group ${receipt.group_id} (${model.rows.length} objects)`);
    return { ok: current, model, browse, digest };
  }
  writeGroups(groups);
  console.log(`derived procurement artifacts from group ${receipt.group_id} (${model.rows.length} objects, ${browse.rows.length} Browse rows, ${digest.row_count} CROL-negative digest rows)`);
  return { ok: true, model, browse, digest };
}

/**
 * Materialize the derived Browse, notice-subject and digest inputs from a
 * checkout that already holds one hydrated procurement group. Absent or
 * disagreeing hydration is an error. This never rebuilds the group from Git.
 */
export function derivePinnedInputsFromHydratedGroup(rootDir, { check = false } = {}) {
  const root = rootUrlFromDir(rootDir);
  const receipt = readHydratedInput(fileURLToPath(root));
  if (!receipt) {
    throw new Error("derived procurement artifacts require proof of the just-hydrated release group; refusing to build a replacement from Git");
  }
  return deriveFromHydratedGroup(receipt, artifactPaths(root), { check });
}

function buildAndEmit() {
  const spineBytes = readFileSync(SPINE);
  const awardsBytes = readFileSync(AWARDS);
  const nativeFixturesBytes = readFileSync(activeNativeProcurementUrl());
  const mtaBytes = readFileSync(MTA_SOURCES);
  const analyticsRegisteredBytes = readFileSync(ANALYTICS_REGISTERED);
  const analyticsPaymentsBytes = readFileSync(ANALYTICS_PAYMENTS);
  const { model, browse, digest } = buildProcurementArtifacts(
    JSON.parse(spineBytes.toString("utf8")),
    JSON.parse(awardsBytes.toString("utf8")),
    {
      spineBytes,
      awardsBytes,
      mtaBytes,
      nativeFixtures: JSON.parse(nativeFixturesBytes.toString("utf8")),
      mtaSources: JSON.parse(mtaBytes.toString("utf8")),
      analyticsRegistered: analyticalMaterialization(JSON.parse(analyticsRegisteredBytes.toString("utf8")), ANALYTICS_REGISTERED),
      analyticsPayments: analyticalMaterialization(JSON.parse(analyticsPaymentsBytes.toString("utf8")), ANALYTICS_PAYMENTS),
    },
  );
  const groups = [
    shardedModelGroup(model),
    noticeSubjectBucketGroup(model, DEFAULT_PATHS),
    browseCapabilityGroup(model, DEFAULT_PATHS),
    browseQueryGroup(browse, model.coherence_receipt.source_model_fingerprint, DEFAULT_PATHS),
    browsePopulationGroup(browse, DEFAULT_PATHS),
    {
      artifactLabel: "stale procurement artifact",
      shardLabel: null,
      shardDir: null,
      expectedNames: null,
      outputs: [
        [DIGEST_OUT, serialized(digest)],
      ],
    },
  ];
  if (process.argv.includes("--check")) {
    if (!checkGroups(groups)) process.exitCode = 1;
    if (!checkNoticeSubjectsProjection(model, DEFAULT_PATHS)) process.exitCode = 1;
    if (!process.exitCode) console.log(`procurement artifacts current (${model.rows.length} objects)`);
    return;
  }
  writeGroups(groups);
  writeCheckReceipt(model, groups);
  console.log(`wrote procurement artifacts (${model.rows.length} objects, ${browse.rows.length} Browse rows, ${digest.row_count} CROL-negative digest rows)`);
}

function checkCommittedNoticeSubjectsAgainstModelFingerprint() {
  let lookup;
  let model;
  try {
    lookup = JSON.parse(readFileSync(NOTICE_SUBJECTS_OUT, "utf8"));
    model = JSON.parse(readFileSync(MODEL_OUT, "utf8"));
  } catch {
    console.error("stale procurement artifact: notice subjects lookup or shared model is unreadable");
    return false;
  }
  const result = checkNoticeProcurementSubjectsLookup(lookup, {
    expectedSourceModelFingerprint: model?.coherence_receipt?.source_model_fingerprint || null,
    expectedGeneratedAt: model?.generated_at || null,
    manifestDescriptor: model?.notice_procurement_subjects,
  });
  if (result.ok) return true;
  for (const item of result.findings) {
    console.error(`stale notice procurement subjects projection: ${item.code}: ${item.message}`);
  }
  return false;
}

function main() {
  // Derived-only runs are for the group just hydrated into this checkout.
  // They require that receipt's digest and never fall through to a Git rebuild.
  if (process.argv.includes("--derived-only")) {
    const sourceFlag = process.argv.indexOf("--source-dir");
    let rootDir = fileURLToPath(ROOT);
    if (sourceFlag !== -1) {
      const dir = process.argv[sourceFlag + 1];
      if (!dir || dir.startsWith("--")) {
        console.error("--source-dir requires a directory");
        process.exitCode = 1;
        return;
      }
      rootDir = dir;
    }
    try {
      const result = derivePinnedInputsFromHydratedGroup(rootDir, {
        check: process.argv.includes("--check"),
      });
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    return;
  }
  // A build that hydrated a release group derives from that group. The probe
  // that would let the boundary skip a rebuild never applies to it: the check
  // receipt records the committed inputs, which are not this build's input.
  // A digest mismatch still throws here, as it did before --derived-only.
  const hydrated = readHydratedInput(fileURLToPath(ROOT));
  if (hydrated) {
    if (process.argv.includes("--receipt-only")) {
      console.error("procurement artifacts derive from a hydrated release group; rebuild required");
      process.exitCode = 1;
      return;
    }
    const result = deriveFromHydratedGroup(hydrated, DEFAULT_PATHS, {
      check: process.argv.includes("--check"),
    });
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (process.argv.includes("--check")) {
    const verified = checkFromReceipt();
    if (verified) {
      if (!verified.current) process.exitCode = 1;
      if (!checkCommittedNoticeSubjectsAgainstModelFingerprint()) process.exitCode = 1;
      if (!process.exitCode) console.log(`procurement artifacts current (${verified.rowCount} objects)`);
      return;
    }
    // The build boundary probes before deciding to rebuild. A missing or stale
    // receipt is not permission to run the expensive full comparison twice.
    if (process.argv.includes("--receipt-only")) {
      console.error("procurement check receipt unavailable; rebuild required");
      process.exitCode = 1;
      return;
    }
  }
  buildAndEmit();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
