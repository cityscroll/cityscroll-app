// HTTP adapters and the explicit provider for the public procurement
// capabilities. The provider reads only committed, bounded read models;
// publisher APIs and source-record tables are not request-time dependencies.

import { vendorStem, vendorStemMatchKey } from "../../site/vendor_stem.mjs";
import { readVendorEvidence } from "./lib/vendor_document_evidence.mjs";
import { isDataPlaneEnabled } from "./lib/data_plane_origin.mjs";
import { vendorDossierPayments } from "./vendor_payments.mjs";
import { vendorDossierContractRecord } from "./vendor_contract_record.mjs";
import { loadAnalyticalProjectionDocument } from "../../site/analytical_projection_shards.mjs";
import {
  composeProcurementBrowseCapabilityContract,
  loadProcurementBrowseCapabilityDetails,
  loadProcurementBrowseCapabilityFilterTier,
  procurementBrowseCapabilityEntryMatches,
  procurementBrowseCapabilityEnvelope,
  PROCUREMENT_BROWSE_CAPABILITY_INDEX_PATH,
  PROCUREMENT_BROWSE_CAPABILITY_INDEX_SCHEMA,
} from "../../capabilities/procurement_browse_capability_read.mjs";
import {
  ANALYTICAL_MEASURES,
  ANALYTICAL_PROJECTION_URL,
  analyticalDrillThroughHref,
} from "../../site/analytical_projection.mjs";
import { ANALYTICAL_PROJECTION_SCHEMA, REGISTERED_CONTRACT_PROJECTION } from "../../site/analytical_projection_contract.mjs";
import { researchResponseBytes, RESEARCH_STRUCTURED_MAX_BYTES, fitResearchBrowsePage } from "../../capabilities/research_response_limits.mjs";
import { analyzeContractsProjection, registeredGroupRows, registeredContractReference } from "../../capabilities/contracts_analysis_projection.mjs";
import { procurementDetailIndex } from "../../capabilities/procurement_detail_index.mjs";
import {
  CONTRACT_GET_CAPABILITY_REFERENCE,
  CONTRACT_GET_LIMITS,
  CONTRACT_GET_PROVIDER_ID,
  CONTRACT_REPRESENTATIONS,
  CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
  CONTRACTS_BROWSE_LIMITS,
  CONTRACTS_BROWSE_PROVIDER_ID,
  executeContractGet,
  executeContractsBrowse,
} from "../../capabilities/contracts.mjs";
import {
  CONTRACTS_ANALYSIS_AVAILABILITY,
  CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
  CONTRACTS_ANALYSIS_LIMITS,
  CONTRACTS_ANALYSIS_PROVIDER_ID,
  CONTRACTS_ANALYSIS_REPRESENTATIONS,
  executeContractsAnalysis,
} from "../../capabilities/contracts_analysis.mjs";

import { serializeCapabilityXml, wantsSemanticXml, SEMANTIC_VIEW_XML_CONTENT_TYPE } from "../../capabilities/semantic_view_projection.mjs";
import { handleDataPlaneRequest } from "./lib/data_plane_origin.mjs";
import {
  PROCUREMENT_GROUP_ORIGIN,
  ProcurementGroupError,
  procurementGroupReadsEnabled,
  withProcurementGroup,
} from "../../site/procurement_release_reader.mjs";

const SHARED_MODEL_ORIGIN = "https://cityscroll.org";
const SHARED_MODEL_PATH = "/data/shared_procurement_read_model.json";
const ANALYTICAL_PROJECTION_ORIGIN = "https://cityscroll.org";

export const CONTRACT_GET_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.contract-get@1",
  capabilityReference: CONTRACT_GET_CAPABILITY_REFERENCE,
  providerId: CONTRACT_GET_PROVIDER_ID,
  route: "GET /contract",
  surface: "Contract detail",
  representations: CONTRACT_REPRESENTATIONS,
});

export const CONTRACTS_BROWSE_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.contracts-browse@1",
  capabilityReference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
  providerId: CONTRACTS_BROWSE_PROVIDER_ID,
  route: "GET /contracts",
  surface: "Contracts browse",
  representations: CONTRACT_REPRESENTATIONS,
});

export const CONTRACTS_ANALYSIS_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.contracts-analysis@1",
  capabilityReference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
  providerId: CONTRACTS_ANALYSIS_PROVIDER_ID,
  route: "GET /contracts/analysis",
  surface: "Contracts analysis",
  representations: CONTRACTS_ANALYSIS_REPRESENTATIONS,
});

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Accept, Content-Type",
  };
}

function json(body, status = 200, cacheControl = "no-store", extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      ...extraHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function staticAssetUrl(path) {
  return `${SHARED_MODEL_ORIGIN}${path}`;
}

async function readStaticJson(path) {
  const response = await fetch(staticAssetUrl(path), {
    headers: { Accept: "application/json" },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!response.ok) throw new Error(`shared procurement read model ${response.status}`);
  return response.json();
}

/**
 * Read one published dataset for the contracts views. The data store is asked
 * first, in process: a Worker's fetch to its own zone is not routed back
 * through the Worker, so for a dataset Pages no longer uploads the public
 * address answers 200 with an HTML page. Only a path the data store does not
 * hold is read from Pages, and a store failure is never retried there.
 */
async function readAnalyticalProjectionJson(env, path, { signal } = {}) {
  const url = `${ANALYTICAL_PROJECTION_ORIGIN}/${path}`;
  const headers = { Accept: "application/json" };
  const held = await handleDataPlaneRequest(new Request(url, { headers }), env);
  signal?.throwIfAborted();
  const response = held || await fetch(url, { headers, signal, cf: { cacheTtl: 300, cacheEverything: true } });
  if (!response.ok) throw new Error(`registered contract analytical projection ${response.status} for ${path}`);
  return response.json();
}

async function readAnalyticalProjection(env, { keepRow, signal } = {}) {
  const injected = env?.ANALYTICAL_PROJECTION
    || env?.ANALYTICAL_REGISTERED_CONTRACTS
    || (env?.schema === ANALYTICAL_PROJECTION_SCHEMA ? env : null);
  if (injected && typeof injected === "object") return keepRow
    ? { ...injected, rows: injected.rows.filter(keepRow) }
    : injected;
  // The published document is the index; the population it names lives in
  // bounded shards beside it. A shard that cannot be read fails the request
  // rather than answering from a partial population. Naming a row filter makes
  // the loader take one shard at a time, so at most one shard's text is held
  // beside the parsed rows. The text is about twice the size of those rows.
  const projection = await loadAnalyticalProjectionDocument(
    ANALYTICAL_PROJECTION_URL,
    (path) => readAnalyticalProjectionJson(env, path, { signal }),
    { keepRow: keepRow || (() => true) },
  );
  if (!projection) throw new Error("registered contract analytical projection is incomplete");
  return projection;
}

/**
 * Load the pre-shaped Contracts browse index: the compact filter tier a browse
 * scans, and the envelope its result rows are composed against. A test that
 * already holds a whole read model gets the same index built in memory, so both
 * paths answer through exactly one filter and one composition.
 */
async function readBrowseCapabilityIndex(env) {
  const injectedIndex = env?.PROCUREMENT_BROWSE_CAPABILITY_INDEX
    || (env?.schema === PROCUREMENT_BROWSE_CAPABILITY_INDEX_SCHEMA ? env : null);
  if (injectedIndex && typeof injectedIndex === "object") {
    return { manifest: injectedIndex, entries: injectedIndex.entries || [] };
  }
  const injectedModel = env?.PROCUREMENT_READ_MODEL
    || (env?.schema === "cityscroll.shared_procurement_read_model.v1" ? env : null);
  if (injectedModel && typeof injectedModel === "object") {
    // Building the browse index from a raw shared read model depends on
    // presentation search producers. Tests that inject a raw model pass the
    // builder explicitly; production loads the published index shards instead.
    const buildIndex = env?.buildProcurementBrowseCapabilityIndex;
    if (typeof buildIndex !== "function") {
      throw new Error("Contracts browse index builder is required when injecting a raw read model");
    }
    const index = buildIndex(injectedModel);
    return { manifest: index, entries: index.entries };
  }
  const tier = await loadProcurementBrowseCapabilityFilterTier(
    `/data/${PROCUREMENT_BROWSE_CAPABILITY_INDEX_PATH}`,
    readStaticJson,
  );
  if (!tier) throw new Error("Contracts browse index is incomplete");
  return tier;
}

/** The published contract index, one entry per record with its vendor name in the lower-case text the browse filter reads. */
export async function readContractIndexEntries(env) {
  return (await readBrowseCapabilityIndex(env)).entries;
}

function sourceSystemFromRef(ref) {
  return clean(ref).split(":", 1)[0].toLowerCase() || null;
}

function encodeCursor(id) {
  return btoa(id).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The browse cursor that resumes after one contract row, in either population. */
export function contractsBrowseCursor(row, input) {
  return encodeCursor(input.population === "registered" ? `registered:${row.id}` : row.procurement_id);
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  const padded = cursor.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - cursor.length % 4) % 4);
  const decoded = atob(padded);
  return decoded || null;
}

/**
 * Display facts for one registered contract, taken from the analytical
 * projection row the reference already names. Additive: the reference keeps its
 * `id`, `procurement_id`, and `href` contract, and a consumer that ignores
 * `summary` reads exactly what it read before.
 */
function registeredContractSummary(row) {
  const amount = row.current_registered_amount == null || row.current_registered_amount === ""
    ? null : Number(row.current_registered_amount);
  return {
    title: clean(row.contract_purpose) || null,
    vendor: clean(row.prime_vendor) || null,
    agency: clean(row.agency) || null,
    pin: clean(row.pin) || null,
    amount: Number.isFinite(amount) ? amount : null,
    registration_date: clean(row.registration_date) || null,
    fiscal_year: Number.isInteger(row.registration_fiscal_year) ? row.registration_fiscal_year : null,
    award_method: clean(row.award_method) || null,
    industry: clean(row.industry) || null,
    amount_band: clean(row.contract_amount_band) || null,
  };
}

/** Distinct, sorted filter values the whole registered population carries. */
function registeredFilterOptions(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const distinct = (field) => [...new Set(list.map((row) => clean(row?.[field])).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return {
    agency: distinct("agency"),
    award_method: distinct("award_method"),
    industry: distinct("industry"),
    fiscal_year: [...new Set(list.map((row) => row?.registration_fiscal_year).filter(Number.isInteger))].sort((a, b) => b - a),
    amount_band: distinct("contract_amount_band"),
  };
}

/**
 * Adapter-level refinements for the registered population. The capability
 * input stays exactly the declared one; award method, industry, a keyword and a
 * recency order narrow or order the same population before the page is cut, so
 * `total_matches` and the cursor describe what the reader sees.
 */
function registeredPageRefinement(env) {
  const refinement = env?.REGISTERED_PAGE_REFINEMENT || {};
  const method = clean(refinement.awardMethod);
  const industry = clean(refinement.industry);
  const terms = clean(refinement.query).toLowerCase().split(" ").filter(Boolean);
  const keep = (row) => {
    if (method && clean(row.award_method) !== method) return false;
    if (industry && clean(row.industry) !== industry) return false;
    if (terms.length) {
      const text = `${row.contract_purpose || ""} ${row.prime_vendor || ""} ${row.agency || ""} ${row.pin || ""} ${row.prime_contract_id || ""}`.toLowerCase();
      if (!terms.every((term) => text.includes(term))) return false;
    }
    return true;
  };
  const compare = refinement.order === "recent"
    ? (a, b) => clean(b.registration_date).localeCompare(clean(a.registration_date)) || a.prime_contract_id.localeCompare(b.prime_contract_id)
    : (a, b) => a.prime_contract_id.localeCompare(b.prime_contract_id);
  return { keep, compare };
}

export function workerContractGet(env) {
  return Object.freeze({
    capabilityReference: CONTRACT_GET_CAPABILITY_REFERENCE,
    providerId: CONTRACT_GET_PROVIDER_ID,
    async execute(input) {
      try {
        // Exact reads must not load the shared object-detail family. Its
        // population shards are bounded for the Pages file limit, not for a
        // Worker isolate: parsing one of them alongside this bundle can cross
        // the runtime memory limit before the requested object is selected.
        // The Contracts capability index carries the same projection in a
        // compact filter tier plus one bounded detail shard for this id.
        const { manifest, entries } = await readBrowseCapabilityIndex(env);
        const entry = entries.find((candidate) => candidate.procurement_id === input.procurementId.trim());
        if (!entry) return { capability_reference: CONTRACT_GET_CAPABILITY_REFERENCE, availability: "not_yet_public", contract: null, error: "not-found" };
        const [detail] = await loadProcurementBrowseCapabilityDetails(
          `/data/${PROCUREMENT_BROWSE_CAPABILITY_INDEX_PATH}`,
          manifest,
          [entry],
          readStaticJson,
        ) || [];
        if (!detail) throw new Error("Contracts capability detail is incomplete");
        return {
          capability_reference: CONTRACT_GET_CAPABILITY_REFERENCE,
          availability: "available",
          contract: composeProcurementBrowseCapabilityContract(procurementBrowseCapabilityEnvelope(manifest), detail),
          error: null,
        };
      } catch (error) {
        console.error("contract read model unavailable:", String(error?.message || error));
        return { capability_reference: CONTRACT_GET_CAPABILITY_REFERENCE, availability: "unavailable", contract: null, error: "unavailable" };
      }
    },
  });
}

export function workerContractsBrowse(env) {
  return Object.freeze({
    capabilityReference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
    providerId: CONTRACTS_BROWSE_PROVIDER_ID,
    async execute(input) {
      try {
        if (input.population === "registered") {
          const detailIndex = await readProcurementDetailIndex(env);
          const projection = await readAnalyticalProjection(env);
          const refine = registeredPageRefinement(env);
          const matches = [...new Map(registeredGroupRows(projection.rows, input).filter(refine.keep).map((row) => [row.prime_contract_id, row])).values()]
            .sort(refine.compare);
          const cursorId = decodeCursor(input.cursor);
          const after = cursorId ? matches.findIndex((row) => `registered:${row.prime_contract_id}` === cursorId) : -1;
          if (input.cursor && (!cursorId || after < 0)) throw new TypeError("invalid registered cursor");
          const limit = input.limit || CONTRACTS_BROWSE_LIMITS.default;
          const results = matches.slice(after + 1, after + 1 + limit).map((row) => ({
            ...registeredContractReference(row.prime_contract_id, detailIndex),
            summary: registeredContractSummary(row),
          }));
          const result = {
            capability_reference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
            availability: results.length ? "complete" : "empty", results, total_matches: matches.length,
            pagination: { limit, returned: results.length, truncated: false, next_cursor: null },
            coverage: {
              population: "registered",
              identity: "exact prime_contract_id",
              detail_resolution: detailIndex?.resolution || "not_resolved",
              not_retrievable_reason: "A null procurement_id and href mean no individual detail record is published.",
              matched_current_registered_amount: matches.reduce((sum, row) => sum + (Number.isFinite(Number(row.current_registered_amount)) ? Number(row.current_registered_amount) : 0), 0),
              filter_options: registeredFilterOptions(projection.rows),
            },
            freshness: { as_of: projection.source_population?.observed_at || projection.generated_at || projection.snapshot_date || "unknown" }, error: null,
          };
          const paginate = () => {
            result.pagination.returned = results.length;
            result.pagination.truncated = after + 1 + results.length < matches.length;
            result.pagination.next_cursor = result.pagination.truncated ? encodeCursor(`registered:${results.at(-1).id}`) : null;
          };
          paginate();
          while (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES && results.length > 1) { results.pop(); paginate(); }
          return result;
        }
        // The filter tier is the whole population in its smallest filterable
        // form, so a match count is exact without materializing anything. Only
        // the page that is actually returned is read in full and composed.
        const { manifest, entries } = await readBrowseCapabilityIndex(env);
        const cursorId = decodeCursor(input.cursor);
        if (input.cursor && !cursorId) throw new Error("invalid cursor");
        const vendorKey = env?.VENDOR_DOCUMENT_STEM ? vendorStemMatchKey(env.VENDOR_DOCUMENT_STEM) : null;
        const matches = entries.filter((entry) => procurementBrowseCapabilityEntryMatches(entry, input)
          && (!vendorKey || vendorStemMatchKey(entry.vendor) === vendorKey));
        const after = cursorId ? matches.findIndex((entry) => entry.procurement_id === cursorId) : -1;
        if (cursorId && after < 0) throw new Error("invalid cursor");
        const limit = input.limit || CONTRACTS_BROWSE_LIMITS.default;
        const start = after + 1;
        const page = matches.slice(start, start + limit);
        const truncated = start + page.length < matches.length;
        const details = await loadProcurementBrowseCapabilityDetails(
          `/data/${PROCUREMENT_BROWSE_CAPABILITY_INDEX_PATH}`,
          manifest,
          page,
          readStaticJson,
        );
        // A page the index cannot supply in full is a truncated index, not a
        // shorter page. Reporting it as unavailable keeps a partial read from
        // being published as a complete answer.
        if (!details) throw new Error("Contracts browse detail is incomplete");
        const results = details.map((detail) => composeProcurementBrowseCapabilityContract(manifest, detail));
        const answer = {
          capability_reference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE,
          availability: results.length ? "complete" : "empty",
          results,
          total_matches: matches.length,
          pagination: {
            limit,
            returned: results.length,
            truncated,
            next_cursor: truncated ? encodeCursor(results.at(-1).procurement_id) : null,
          },
          coverage: {
            sources: manifest.sources || {},
            publication: manifest.publication || null,
          },
          freshness: { ...manifest.freshness },
          error: null,
        };
        // A tool answer is cut to the size a model can read. A vendor page lists
        // every contract, so its read keeps the whole page of rows.
        return vendorKey ? answer : fitResearchBrowsePage(answer, (row) => encodeCursor(row.procurement_id));
      } catch (error) {
        console.error("contracts browse read model unavailable:", String(error?.message || error));
        return { capability_reference: CONTRACTS_BROWSE_CAPABILITY_REFERENCE, availability: "unavailable", results: null, total_matches: null, pagination: null, coverage: null, freshness: null, error: "unavailable" };
      }
    },
  });
}

function analyticalInputFilters(input) {
  return {
    ...(input.agency == null ? {} : { agency: input.agency }),
    ...(input.vendor == null ? {} : { prime_vendor: input.vendor }),
    ...(input.fiscalYear == null ? {} : { registration_fiscal_year: input.fiscalYear }),
    ...(input.amountBand == null ? {} : { contract_amount_band: input.amountBand }),
    ...(input.minAmount == null ? {} : { min_amount: input.minAmount }),
    ...(input.maxAmount == null ? {} : { max_amount: input.maxAmount }),
    ...(input.retroactive == null ? {} : { retroactive: input.retroactive }),
    ...(input.cityRecordMatch == null ? {} : { city_record_match: input.cityRecordMatch }),
  };
}

function publicAnalyticalFilters(input) {
  return {
    group_by: input.groupBy || "agency",
    measure: input.measure || "current",
    ...(input.agency == null ? {} : { agency: input.agency }),
    ...(input.vendor == null ? {} : { vendor: input.vendor }),
    ...(input.fiscalYear == null ? {} : { fiscal_year: input.fiscalYear }),
    ...(input.amountBand == null ? {} : { amount_band: input.amountBand }),
    ...(input.minAmount == null ? {} : { min_amount: input.minAmount }),
    ...(input.maxAmount == null ? {} : { max_amount: input.maxAmount }),
    ...(input.retroactive == null ? {} : { retroactive: input.retroactive }),
    ...(input.cityRecordMatch == null ? {} : { city_record_match: input.cityRecordMatch }),
    limit: input.limit || CONTRACTS_ANALYSIS_LIMITS.defaultGroups,
  };
}

function analyticalMeasure(measure) {
  const id = ANALYTICAL_MEASURES[measure];
  const definition = REGISTERED_CONTRACT_PROJECTION.measures[id];
  const isCount = measure === "count";
  return {
    key: measure,
    id,
    label: definition.label,
    reader_label: definition.reader_label,
    aggregation: definition.aggregation,
    value_field: definition.source_field,
    unit: isCount ? "contracts" : "USD",
    fact: "registered_contract",
    not_payment: true,
  };
}

function analyticalGroupFilters(input, groupBy, label) {
  const filters = publicAnalyticalFilters(input);
  delete filters.group_by;
  delete filters.measure;
  delete filters.limit;
  if (groupBy === "agency" && label !== "Unknown / not published") filters.agency = label;
  if (groupBy === "vendor" && label !== "Unknown / not published") filters.vendor = label;
  if (groupBy === "registration_fiscal_year" && label !== "Unknown / not published") filters.fiscal_year = Number(label);
  if (groupBy === "amount_band" && label !== "Unknown / not published") filters.amount_band = label;
  return filters;
}

function analyticalHref(input, groupBy, label) {
  const filters = analyticalGroupFilters(input, groupBy, label);
  return analyticalDrillThroughHref({
    agency: filters.agency,
    prime_vendor: filters.vendor,
    registration_fiscal_year: filters.fiscal_year,
    contract_amount_band: filters.amount_band,
    min_amount: filters.min_amount,
    max_amount: filters.max_amount,
    retroactive: filters.retroactive,
    city_record_match: filters.city_record_match,
  });
}

/**
 * The detail index the analysis answer resolves its contributing contract
 * identifiers through. It is read before the population so the two documents
 * are not held in memory at once, and it is deliberately skipped when the
 * caller injected a substitute projection: resolving a substituted aggregate
 * against the published detail read model would compare two different
 * snapshots, which is the drift the resolution exists to rule out.
 */
/**
 * Read the shared procurement manifest from one immutable release group, in
 * process over the data-plane binding (no subrequest, same resolver the Pages
 * edge uses over HTTP). Returns null when no group is eligible so the caller
 * keeps its existing static read; a group that answered is recorded on
 * `env.PROCUREMENT_GROUP_USE` so the response can name it.
 */
async function readGroupedProcurementManifest(env) {
  if (!procurementGroupReadsEnabled(env)) return null;
  try {
    const { group_id: groupId, value } = await withProcurementGroup({
      transport: env.PROCUREMENT_GROUP_TRANSPORT
        || ((path) => handleDataPlaneRequest(new Request(new URL(path, PROCUREMENT_GROUP_ORIGIN)), env)),
      now: () => Date.now(),
    }, (group) => group.readDataPath(SHARED_MODEL_PATH));
    if (env.PROCUREMENT_GROUP_USE) env.PROCUREMENT_GROUP_USE.group_id = groupId;
    return value;
  } catch (error) {
    if (error instanceof ProcurementGroupError && error.code === "no_eligible_group") return null;
    throw error;
  }
}

async function readProcurementDetailIndex(env) {
  const injected = env?.PROCUREMENT_READ_MODEL
    || (env?.schema === "cityscroll.shared_procurement_read_model.v1" ? env : null);
  if (injected && typeof injected === "object") return procurementDetailIndex(injected);
  if (env?.ANALYTICAL_PROJECTION || env?.ANALYTICAL_REGISTERED_CONTRACTS
    || env?.schema === ANALYTICAL_PROJECTION_SCHEMA) return null;
  try {
    const grouped = await readGroupedProcurementManifest(env);
    return procurementDetailIndex(grouped || await readStaticJson(SHARED_MODEL_PATH));
  } catch (error) {
    // A missing detail index never fails the aggregate; the answer simply
    // stops claiming that any contributing contract can be fetched.
    console.error("procurement detail index unavailable:", String(error?.message || error));
    return null;
  }
}

function analyzeRegisteredContracts(projection, input, detailIndex) {
  return analyzeContractsProjection(projection, input, detailIndex);
}

export function workerContractsAnalysis(env) {
  return Object.freeze({
    capabilityReference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
    providerId: CONTRACTS_ANALYSIS_PROVIDER_ID,
    async execute(input) {
      try {
        const detailIndex = await readProcurementDetailIndex(env);
        return analyzeRegisteredContracts(await readAnalyticalProjection(env), input, detailIndex);
      } catch (error) {
        console.error("Contracts analysis projection unavailable:", String(error?.message || error));
        return {
          capability_reference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
          availability: "unavailable",
          group_by: input.groupBy || "agency",
          measure: null,
          groups: null,
          denominator: null,
          population: null,
          coverage: null,
          contract_detail: null,
          filters: null,
          freshness: null,
          error: "unavailable",
        };
      }
    },
  });
}

// Keep both registered operations together for adapters and tests while each
// capability executor still checks its own reference and provider identity.
export function workerProcurementContracts(env) {
  return Object.freeze({
    get: workerContractGet(env),
    browse: workerContractsBrowse(env),
    analysis: workerContractsAnalysis(env),
  });
}

export function mcpContractGetInput(args = {}) {
  return { procurementId: String(args.procurement_id || args.id || "").trim() };
}

export function mcpContractsBrowseInput(args = {}) {
  return {
    ...(args.population == null ? {} : { population: String(args.population) }),
    ...(args.fiscal_year == null ? {} : { fiscalYear: Number(args.fiscal_year) }),
    ...(args.amount_band == null ? {} : { amountBand: String(args.amount_band) }),
    ...(args.retroactive == null ? {} : { retroactive: args.retroactive === true || args.retroactive === "true" }),
    ...(args.city_record_match == null ? {} : { cityRecordMatch: String(args.city_record_match) }),
    ...(args.group_by == null ? {} : { groupBy: String(args.group_by) }),
    ...(args.group_label == null ? {} : { groupLabel: String(args.group_label) }),
    ...(args.query == null ? {} : { query: String(args.query).trim() }),
    ...(args.agency == null ? {} : { agency: String(args.agency).trim() }),
    ...(args.vendor == null ? {} : { vendor: String(args.vendor).trim() }),
    ...(args.stage == null ? {} : { stage: String(args.stage).trim() }),
    ...(args.source_system == null ? {} : { sourceSystem: String(args.source_system).trim() }),
    ...(args.min_amount == null ? {} : { minAmount: Number(args.min_amount) }),
    ...(args.max_amount == null ? {} : { maxAmount: Number(args.max_amount) }),
    ...(args.limit == null ? {} : { limit: Number(args.limit) }),
    ...(args.cursor == null ? {} : { cursor: String(args.cursor).trim() }),
  };
}

export function mcpContractsAnalysisInput(args = {}) {
  return {
    ...(args.sample_limit == null ? {} : { sampleLimit: Number(args.sample_limit) }),
    ...(args.cursor == null ? {} : { cursor: String(args.cursor) }),
    ...(args.group_by == null ? {} : { groupBy: String(args.group_by).trim() }),
    ...(args.measure == null ? {} : { measure: String(args.measure).trim() }),
    ...(args.agency == null ? {} : { agency: String(args.agency).trim() }),
    ...(args.vendor == null ? {} : { vendor: String(args.vendor).trim() }),
    ...(args.fiscal_year == null ? {} : { fiscalYear: Number(args.fiscal_year) }),
    ...(args.amount_band == null ? {} : { amountBand: String(args.amount_band).trim() }),
    ...(args.min_amount == null ? {} : { minAmount: Number(args.min_amount) }),
    ...(args.max_amount == null ? {} : { maxAmount: Number(args.max_amount) }),
    ...(args.retroactive == null ? {} : { retroactive: !!args.retroactive }),
    ...(args.city_record_match == null ? {} : { cityRecordMatch: String(args.city_record_match).trim() }),
    ...(args.limit == null ? {} : { limit: Number(args.limit) }),
  };
}

function providerForGet(env) { return workerProcurementContracts(env).get; }
function providerForBrowse(env) { return workerProcurementContracts(env).browse; }

function contractSummary(contract) {
  if (contract.id) return `${contract.id} · ${contract.procurement_id || "No individual detail record published"}`;
  const fields = contract.fields || {};
  return [contract.procurement_id, fields.short_title, fields.agency_name, fields.vendor_name]
    .filter(Boolean).join(" · ");
}

export function formatContractText(result) {
  if (result.availability === "available") return contractSummary(result.contract);
  return `Contract is ${result.availability.replaceAll("_", " ")} (${result.error}).`;
}

export function formatContractsBrowseText(result) {
  if (result.availability === "empty") return "No contracts match the bounded filters in the shared read model.";
  if (result.availability === "unavailable") return "Contracts browse is unavailable right now.";
  const lines = result.results.map((contract, index) => `${index + 1}. ${contractSummary(contract)}`);
  if (result.pagination.truncated) lines.push(`More results are available with cursor ${result.pagination.next_cursor}.`);
  return lines.join("\n");
}

export function formatContractsAnalysisText(result) {
  if (result.filters?.discovery?.agency?.status === "unrecognized") return result.filters.discovery.agency.message;
  if (result.availability === "empty") return "No registered contracts match the bounded analytical filters.";
  if (result.availability === "unavailable") return "Contracts analysis is unavailable right now.";
  const measure = `${result.measure.reader_label} (${result.measure.unit})`;
  const lines = [
    `${result.group_by}: ${measure}; denominator ${result.denominator.value.toLocaleString("en-US")} ${result.denominator.unit} across ${result.denominator.contract_count.toLocaleString("en-US")} contracts.`,
    ...result.groups.map((group, index) => `${index + 1}. ${group.label} — ${group.value.toLocaleString("en-US")} ${group.unit}; ${group.contract_count} contracts; ${group.contract_sample.length} sampled. Use the structured browse continuation for every registration.`),
    result.coverage.statement,
    result.contract_detail.identifier_note,
    ...(result.filters.pagination?.next_cursor ? [`More groups: repeat these filters with cursor ${result.filters.pagination.next_cursor}.`] : []),
  ];
  return lines.join("\n");
}

function formatRequested(request) {
  const format = new URL(request.url).searchParams.get("format");
  return format === "text" || (request.headers.get("accept") || "").includes("text/plain");
}

export async function handleContract(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  const url = new URL(request.url);
  const procurementId = String(url.searchParams.get("id") || url.searchParams.get("procurement_id") || "").trim();
  if (!procurementId || procurementId.length > CONTRACT_GET_LIMITS.procurementIdMaximumLength || !procurementId.startsWith("procurement:")) {
    return json({ ok: false, reason: "invalid-request" }, 400);
  }
  const result = await executeContractGet(providerForGet(env), { procurementId });
  if (result.availability === "not_yet_public") return json(result, 404);
  if (result.availability === "unavailable") return json(result, 503);
  if (formatRequested(request)) return new Response(formatContractText(result), { status: 200, headers: { ...corsHeaders(), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=60" } });
  return json(result, 200, "public, max-age=60, s-maxage=300, stale-while-revalidate=3600");
}

async function vendorRegisteredFallback(env, stem) {
  const projection = await readAnalyticalProjection(env, {
    keepRow: (row) => vendorStem(row.prime_vendor) === stem,
    signal: AbortSignal.timeout(3500),
  });
  const rows = [...new Map(projection.rows.map((row) => [row.prime_contract_id, row])).values()]
    .sort((a, b) => clean(b.registration_date).localeCompare(clean(a.registration_date))
      || a.prime_contract_id.localeCompare(b.prime_contract_id));
  if (!rows.length) return { fallback: null, rows, names: [] };
  const summaries = rows.map(registeredContractSummary);
  const amounts = summaries.map((row) => row.amount).filter(Number.isFinite);
  const value = amounts.length
    ? amounts.reduce((sum, amount) => sum + Math.round(amount * 100), 0) / 100
    : null;
  return {
    fallback: {
      label: summaries[0].vendor,
      value,
      contract_count: rows.length,
      amount_count: amounts.length,
      as_of: projection.snapshot_date || projection.generated_at || null,
      contract_sample: rows.slice(0, 10).map((row, index) => ({
        id: row.prime_contract_id,
        ...summaries[index],
      })),
      drill_through: { href: analyticalDrillThroughHref({ prime_vendor: summaries[0].vendor }) },
    },
    rows,
    names: [...new Set(summaries.map((row) => row.vendor))],
  };
}

// The most rows a vendor page reads. The largest vendor in the index has a few hundred.
const VENDOR_DOCUMENT_MAXIMUM_PAGES = 5;

/** Every matching contract for a vendor page, with only the parts of each record the page shows. */
async function readVendorDocumentContracts(env, input) {
  const provider = providerForBrowse(env);
  const first = await executeContractsBrowse(provider, input);
  if (first.availability === "unavailable") return first;
  const pages = [first];
  while (pages.at(-1).pagination.truncated && pages.length < VENDOR_DOCUMENT_MAXIMUM_PAGES) {
    const next = await executeContractsBrowse(provider, { ...input, cursor: pages.at(-1).pagination.next_cursor });
    if (next.availability === "unavailable") return next;
    pages.push(next);
  }
  const results = pages.flatMap((page) => page.results).map((row) => ({
    procurement_id: row.procurement_id,
    fields: row.fields,
    lifecycle_stages: row.lifecycle_stages,
    compatibility: row.compatibility,
  }));
  return { ...first, results, pagination: { ...pages.at(-1).pagination, returned: results.length } };
}

async function withVendorDocument(result, env, stem) {
  const detail = result.results.filter((row) => vendorStem(row?.fields?.vendor_name) === stem);
  const registered = result.results.length ? null : await vendorRegisteredFallback(env, stem).catch(() => null);
  const signal = AbortSignal.timeout(2000);
  const readFile = env?.VENDOR_EVIDENCE_READER || ((path) => readAnalyticalProjectionJson(env, path, { signal }));
  const pageRef = `vendor:stem:${encodeURIComponent(stem)}`;
  const payments = isDataPlaneEnabled(env)
    ? vendorDossierPayments(env, pageRef).catch((error) => {
      console.error("vendor payment totals unavailable for page:", String(error?.message || error));
      return null;
    })
    : null;
  const contractRecord = isDataPlaneEnabled(env)
    ? vendorDossierContractRecord(env, pageRef).catch((error) => {
      console.error("vendor contract record unavailable for page:", String(error?.message || error));
      return null;
    })
    : null;
  const vendorEvidence = await readVendorEvidence(readFile, stem, {
    contractIds: new Set([
      ...detail.map((row) => row.fields.contract_id),
      ...(registered?.fallback?.contract_sample || []).map((row) => row.id),
    ].filter(Boolean)),
    names: detail.length ? detail.map((row) => row.fields.vendor_name) : registered?.names || [],
    categories: registered?.rows.map((row) => row.prime_vendor_mwbe_category).filter(Boolean),
  });
  return {
    ...result,
    registered_fallback: registered?.fallback ?? null,
    ...(!result.results.length && !registered ? { registered_fallback_unavailable: true } : {}),
    vendor_evidence: vendorEvidence,
    vendor_payments: await payments,
    vendor_contract_record: await contractRecord,
  };
}

export async function handleContractsBrowse(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  const url = new URL(request.url);
  const args = Object.fromEntries(url.searchParams);
  if (args.q !== undefined && args.query === undefined) args.query = args.q;
  const registered = args.population === "registered";
  // A registered read cannot carry a keyword, award method, or industry through
  // the declared input, so the adapter hands them to the provider separately.
  const refinement = registered
    ? { awardMethod: args.award_method, industry: args.industry, query: args.query, order: args.order }
    : null;
  if (registered) {
    delete args.query;
    delete args.award_method;
    delete args.industry;
    delete args.order;
  }
  const input = mcpContractsBrowseInput(args);
  const stem = vendorStem(input.vendor);
  const vendorDocument = args.vendor_document === "1" && !registered && stem.length >= 3
    && !wantsSemanticXml(request) && !formatRequested(request);
  try {
    let scopedEnv = env;
    if (refinement) scopedEnv = { ...env, REGISTERED_PAGE_REFINEMENT: refinement };
    if (vendorDocument) scopedEnv = { ...env, VENDOR_DOCUMENT_STEM: stem };
    const result = vendorDocument
      ? await readVendorDocumentContracts(scopedEnv, input)
      : await executeContractsBrowse(providerForBrowse(scopedEnv), input);
    if (result.availability === "unavailable") return json(result, 503);
    if (wantsSemanticXml(request)) {
      return new Response(serializeCapabilityXml(CONTRACTS_BROWSE_CAPABILITY_REFERENCE, result, { route: "/contracts" }), {
        status: 200,
        headers: { ...corsHeaders(), "Content-Type": SEMANTIC_VIEW_XML_CONTENT_TYPE, "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600", Vary: "Accept", "X-Content-Type-Options": "nosniff" },
      });
    }
    if (formatRequested(request)) return new Response(formatContractsBrowseText(result), { status: 200, headers: { ...corsHeaders(), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=60" } });
    const payload = vendorDocument ? await withVendorDocument(result, scopedEnv, stem) : result;
    return json(payload, 200, "public, max-age=60, s-maxage=300, stale-while-revalidate=3600");
  } catch (error) {
    const invalid = /(?:field|bounded|string|finite|integer|amount|cursor|does not accept)/i.test(String(error?.message || error));
    return json({ ok: false, reason: invalid ? "invalid-request" : "unavailable" }, invalid ? 400 : 503);
  }
}

export async function handleContractsAnalysis(request, env, { ctx = null } = {}) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  const url = new URL(request.url);
  const wantsText = formatRequested(request);
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  let cacheKey = null;
  if (edgeCache) {
    const cacheUrl = new URL("/contracts/analysis", url.origin);
    const sortedEntries = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of sortedEntries) cacheUrl.searchParams.append(k, v);
    cacheUrl.searchParams.set("_fmt", wantsText ? "txt" : "json");
    if (procurementGroupReadsEnabled(env)) cacheUrl.searchParams.set("_grp", "1");
    cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) return cached;
  }
  const input = {
    ...(url.searchParams.has("sample_limit") ? { sampleLimit: Number(url.searchParams.get("sample_limit")) } : {}),
    ...(url.searchParams.has("cursor") ? { cursor: String(url.searchParams.get("cursor")) } : {}),
    ...(url.searchParams.has("identifiers") ? { identifiers: String(url.searchParams.get("identifiers")) } : {}),
    ...(url.searchParams.has("group_by") ? { groupBy: String(url.searchParams.get("group_by")) } : {}),
    ...(url.searchParams.has("groupBy") ? { groupBy: String(url.searchParams.get("groupBy")) } : {}),
    ...(url.searchParams.has("measure") ? { measure: String(url.searchParams.get("measure")) } : {}),
    ...(url.searchParams.has("agency") ? { agency: String(url.searchParams.get("agency")) } : {}),
    ...(url.searchParams.has("vendor") ? { vendor: String(url.searchParams.get("vendor")) } : {}),
    ...(url.searchParams.has("fiscal_year") ? { fiscalYear: Number(url.searchParams.get("fiscal_year")) } : {}),
    ...(url.searchParams.has("fy") ? { fiscalYear: Number(url.searchParams.get("fy")) } : {}),
    ...(url.searchParams.has("amount_band") ? { amountBand: String(url.searchParams.get("amount_band")) } : {}),
    ...(url.searchParams.has("min_amount") ? { minAmount: Number(url.searchParams.get("min_amount")) } : {}),
    ...(url.searchParams.has("max_amount") ? { maxAmount: Number(url.searchParams.get("max_amount")) } : {}),
    ...(url.searchParams.has("retroactive") ? { retroactive: url.searchParams.get("retroactive") === "true" } : {}),
    ...(url.searchParams.has("city_record_match") ? { cityRecordMatch: String(url.searchParams.get("city_record_match")) } : {}),
    ...(url.searchParams.has("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}),
  };
  try {
    const groupUse = { group_id: null };
    const scopedEnv = procurementGroupReadsEnabled(env) ? { ...env, PROCUREMENT_GROUP_USE: groupUse } : env;
    const result = await executeContractsAnalysis(workerProcurementContracts(scopedEnv).analysis, input);
    const groupHeader = groupUse.group_id ? { "X-Procurement-Data-Group": groupUse.group_id } : {};
    if (result.availability === "unavailable") return json(result, 503);
    const response = wantsText
      ? new Response(formatContractsAnalysisText(result), { status: 200, headers: { ...corsHeaders(), ...groupHeader, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600" } })
      : json(result, 200, "public, max-age=60, s-maxage=300, stale-while-revalidate=3600", groupHeader);
    if (edgeCache && cacheKey) {
      const putPromise = edgeCache.put(cacheKey, response.clone()).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(putPromise);
    }
    return response;
  } catch (error) {
    const invalid = /(?:field|bounded|string|finite|integer|measure|group|fiscal|amount|cityRecord|does not accept)/i.test(String(error?.message || error));
    return json({ ok: false, reason: invalid ? "invalid-request" : "unavailable" }, invalid ? 400 : 503);
  }
}
