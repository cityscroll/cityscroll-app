#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AWARD_SOURCE_REGISTRY } from "../site/external_awards.js";
import { withTempDir } from "./lib/with_temp_dir.mjs";
import { DEFAULT_PIN, hydrateContractsAwardsRelease } from "./hydrate_contracts_awards_release.mjs";
import { checkGeneratedSourceFiles } from "./generate_source_docs.mjs";
import { contentDigest } from "./lib/source_content_digest.mjs";
import {
  awardCoverage,
  classifyMocsFieldCase,
  loadSourceContractFixtures,
  loadSourceContracts,
  readRetainedVintage,
  resolveProbeEndpoint,
  retainedVintageReference,
  validateSourceContractFixtures,
  validateSourceContracts,
  verifyCodeReferences,
} from "./source_contracts.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DAY_MS = 86_400_000;
const LIVE_CONCURRENCY = 4;
const NETWORK_RETRY = 3;
const DEFAULT_UA = "CityScrollSourceContracts/1.0 (+https://cityscroll.org; source-contract monitor)";
// Publishers often ignore Range and would otherwise send the whole file.
// A header plus one complete row fits well inside this prefix.
const CSV_SAMPLE_BYTE_CAP = 256 * 1024;

export function freshnessLimit(contract) {
  return Number(
    contract.freshness_contract?.max_stale_days
    || contract.freshness_policy?.limit_days
    || contract.max_stale_days
    || 0
  );
}

function ageDays(epochMs, nowMs = Date.now()) {
  return (nowMs - epochMs) / DAY_MS;
}

/** Socrata floating timestamps carry no zone; the registry reads every clock as UTC. */
export function parsePublisherInstant(value) {
  if (typeof value !== "string" || !value.trim()) return NaN;
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value.trim()) ? value.trim() : `${value.trim()}Z`;
  return Date.parse(zoned);
}

function isoDay(epochMs) {
  return Number.isFinite(epochMs) ? new Date(epochMs).toISOString().slice(0, 10) : "unknown";
}

export { contentDigest } from "./lib/source_content_digest.mjs";

function readRetainedContentReceipt(contract, options = {}) {
  if (options.retainedReceipt) return options.retainedReceipt;
  const check = contract.freshness_contract?.republish_content_check;
  if (check?.mode !== "content_digest" || !check.artifact_path) return null;
  try {
    return JSON.parse(readFileSync(join(ROOT, check.artifact_path), "utf8"));
  } catch {
    return null;
  }
}

let registryMemo = null;
function registry() {
  if (!registryMemo) {
    try { registryMemo = loadSourceContracts(); } catch { registryMemo = { contracts: [], first_class_artifacts: [] }; }
  }
  return registryMemo;
}

/** What our retained snapshot says its own vintage is, for a two-clock finding. */
export function retainedVintageFor(contract) {
  const pin = contract?.freshness_contract?.stable_reference;
  if (pin?.retained_vintage_at) {
    return { at: pin.retained_vintage_at, artifact_path: null, field: "freshness_contract.stable_reference.retained_vintage_at" };
  }
  return readRetainedVintage(retainedVintageReference(registry(), contract));
}

/**
 * A freshness finding names both clocks and which side is behind, so the issue
 * it opens says whether the publisher stopped publishing or our acquisition
 * stopped landing. Without both dates a reader cannot tell those apart.
 */
export function staleFinding(contract, { clockField, publisherAt, limitDays, kind = "source", sampled = false }) {
  const retained = retainedVintageFor(contract);
  const retainedAt = parsePublisherInstant(retained?.at);
  const age = Math.floor(ageDays(publisherAt));
  const staleSide = sampled || !Number.isFinite(retainedAt)
    ? "unknown"
    : (retainedAt >= publisherAt ? "publisher" : "acquisition");
  const retainedText = Number.isFinite(retainedAt)
    ? `retained vintage ${isoDay(retainedAt)}${retained.artifact_path ? ` from ${retained.artifact_path} ${retained.field}` : ""}`
    : "retained vintage not declared";
  const sideText = sampled ? "an unordered sample cannot establish which side is behind" : {
    publisher: "our retained snapshot is at or after the publisher clock, so the publisher has not published since",
    acquisition: "our retained snapshot predates the publisher clock, so acquisition has not landed the publisher's latest",
    unknown: "no retained vintage is declared, so neither side can be shown as the stale one",
  }[staleSide];
  const message = `${contract.id}: ${kind} is stale (publisher ${clockField} ${isoDay(publisherAt)}, ${age} days; limit ${limitDays}; ${retainedText}; ${sideText})`;
  const error = new Error(message);
  error.finding = {
    schema: "cityscroll.source_contract_finding.v1",
    source_contract_id: contract.id,
    classification: "stale",
    publisher_clock_basis: clockField,
    publisher_updated_at: Number.isFinite(publisherAt) ? new Date(publisherAt).toISOString() : null,
    publisher_age_days: age,
    limit_days: limitDays,
    retained_vintage_at: Number.isFinite(retainedAt) ? new Date(retainedAt).toISOString() : null,
    retained_vintage_artifact: retained?.artifact_path || null,
    retained_vintage_field: retained?.field || null,
    stale_side: staleSide,
    ...(sampled ? { bounded_sample: true } : {}),
  };
  return error;
}

function causeMessage(error) {
  if (!error) return "unknown error";
  const cause = error.cause;
  if (cause?.code) return `${cause.code}${cause.hostname ? ` ${cause.hostname}` : ""}`;
  if (cause?.message) return cause.message;
  return error.message || String(error);
}

/** Wrap network failures so every line names source id + URL class. */
export function formatFetchError(contractId, urlClass, error, url) {
  const host = (() => {
    try { return new URL(url).host; } catch { return ""; }
  })();
  const detail = causeMessage(error);
  return `${contractId}: ${urlClass} fetch failed${host ? ` (${host})` : ""}${detail ? `: ${detail}` : ""}`;
}

export async function labeledFetch(contractId, urlClass, url, options = {}) {
  const headers = {
    "User-Agent": DEFAULT_UA,
    Accept: "application/json, text/html, application/xml, text/plain, */*",
    ...(options.headers || {}),
  };
  let lastError;
  for (let attempt = 0; attempt <= NETWORK_RETRY; attempt += 1) {
    try {
      const response = await fetch(url, { ...options, headers });
      // Transient upstream 429/5xx (common on Socrata under parallel load) — retry with backoff.
      if ((response.status === 429 || (response.status >= 500 && response.status <= 599)) && attempt < NETWORK_RETRY) {
        await new Promise((r) => setTimeout(r, [500, 1500, 4000][attempt] ?? 4000));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < NETWORK_RETRY) {
        await new Promise((r) => setTimeout(r, [500, 1500, 4000][attempt] ?? 4000));
        continue;
      }
    }
  }
  throw new Error(formatFetchError(contractId, urlClass, lastError, url));
}

async function responseJson(response, label) {
  let body;
  try { body = await response.json(); } catch {
    throw new Error(`${label}: response is not JSON`);
  }
  return body;
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  }
  const n = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

export async function verifySocrata(contract, options = {}) {
  const metaUrl = `${contract.domain}/api/views/${contract.dataset_id}`;
  const metadataResponse = await labeledFetch(contract.id, "metadata", metaUrl);
  if (!metadataResponse.ok) throw new Error(`${contract.id}: metadata HTTP ${metadataResponse.status}`);
  const metadata = await responseJson(metadataResponse, contract.id);
  // "filter" is a Socrata filtered view (e.g. Current Solicitations 3khw-qi8f) — still tabular.
  if (!["dataset", "table", "filter"].includes(metadata.assetType)) {
    throw new Error(`${contract.id}: expected a tabular dataset, got ${metadata.assetType || "unknown"}`);
  }
  const fields = new Set((metadata.columns || []).map((column) => column.fieldName));
  const missing = contract.required_fields.filter((field) => !fields.has(field));
  if (missing.length) throw new Error(`${contract.id}: missing fields ${missing.join(", ")}`);
  if (!Number.isFinite(metadata.rowsUpdatedAt)) throw new Error(`${contract.id}: no rowsUpdatedAt freshness timestamp`);
  // A contract may name the publisher column that states the vintage. Reading it
  // keeps the monitor on the same declared field the builder ingests, instead of
  // gating on the row-write stamp while the builder gates on the published one.
  const vintageField = contract.freshness_contract?.publisher_vintage_field;
  const publisherAt = vintageField
    ? await publisherDeclaredVintage(contract, vintageField)
    : metadata.rowsUpdatedAt * 1000;
  const clockField = vintageField || "rowsUpdatedAt";
  const age = ageDays(publisherAt);
  if (age < -2) throw new Error(`${contract.id}: ${clockField} is unexpectedly in the future`);

  // Pointer-class / recon-only sources: existence + schema only (no ingest freshness gate).
  const pointerClass = contract.contract_class === "pointer"
    || contract.stale_policy === "skip"
    || (contract.status === "disabled" && contract.contract_class === "pointer");
  const pin = contract.freshness_contract?.stable_reference;
  const limit = freshnessLimit(contract);
  if (!pointerClass && pin) {
    const pinned = parsePublisherInstant(pin.publisher_updated_at);
    if (publisherAt !== pinned) {
      const contentCheck = contract.freshness_contract?.republish_content_check;
      const retainedReceipt = readRetainedContentReceipt(contract, options);
      if (contentCheck?.mode === "content_digest" && retainedReceipt?.content_digest?.digest) {
        const contentUrl = new URL(`${contract.domain}/resource/${contract.dataset_id}.geojson`);
        contentUrl.searchParams.set("$limit", "50000");
        const contentResponse = await labeledFetch(contract.id, "content", contentUrl.toString());
        if (!contentResponse.ok) throw new Error(`${contract.id}: content HTTP ${contentResponse.status}`);
        const contentBody = await responseJson(contentResponse, contract.id);
        const contentRows = Array.isArray(contentBody)
          ? contentBody
          : contentBody?.type === "FeatureCollection" && Array.isArray(contentBody.features)
            ? contentBody.features
            : null;
        if (!contentRows) throw new Error(`${contract.id}: content response is not tabular rows`);
        const digest = contentDigest(contentRows, contract.required_fields);
        if (digest === retainedReceipt.content_digest.digest) {
          options.onObservation?.({
            publisher_clock_basis: clockField,
            publisher_updated_at: new Date(publisherAt).toISOString(),
            status: "affirmed",
            content_digest: digest,
            stable_reference: {
              publisher_updated_at: new Date(publisherAt).toISOString(),
              retained_vintage_at: new Date(publisherAt).toISOString(),
              observed_on: isoDay(publisherAt),
            },
          });
          return `${contract.dataset_id} · republished, content unchanged at ${isoDay(publisherAt)} (${clockField}; retained pin unchanged)`;
        }
      }
      throw new Error(
        `${contract.id}: publisher republished (${clockField} ${isoDay(publisherAt)}; `
        + `pinned stable reference ${isoDay(pinned)}) — re-acquire the retained snapshot and re-pin`,
      );
    }
  } else if (!pointerClass && age > limit) {
    throw staleFinding(contract, { clockField, publisherAt, limitDays: limit });
  }

  const sampleUrl = new URL(`${contract.domain}/resource/${contract.dataset_id}.json`);
  sampleUrl.searchParams.set("$limit", "1");
  const sampleResponse = await labeledFetch(contract.id, "sample", sampleUrl.toString());
  if (!sampleResponse.ok) throw new Error(`${contract.id}: sample HTTP ${sampleResponse.status}`);
  const rows = await responseJson(sampleResponse, contract.id);
  if (!Array.isArray(rows) || rows.length === 0 || typeof rows[0] !== "object") {
    throw new Error(`${contract.id}: source returned no tabular sample row`);
  }
  if (pointerClass) {
    return `${contract.dataset_id} · reachable (pointer; freshness not gated; ${Math.max(0, Math.floor(age))}d since ${clockField})`;
  }
  if (pin) {
    return `${contract.dataset_id} · stable reference unchanged at ${isoDay(publisherAt)} (${clockField}; ${Math.max(0, Math.floor(age))}d)`;
  }
  return `${contract.dataset_id} · ${Math.max(0, Math.floor(age))}d old (${clockField})`;
}

/** Read the publisher column a contract declares as its vintage. */
async function publisherDeclaredVintage(contract, field) {
  const url = new URL(`${contract.domain}/resource/${contract.dataset_id}.json`);
  url.searchParams.set("$select", `max(${field}) as latest`);
  const response = await labeledFetch(contract.id, "vintage", url.toString());
  if (!response.ok) throw new Error(`${contract.id}: vintage HTTP ${response.status}`);
  const rows = await responseJson(response, contract.id);
  const latest = parsePublisherInstant(rows?.[0]?.latest);
  if (!Number.isFinite(latest)) {
    throw new Error(`${contract.id}: declared publisher vintage field ${field} carries no value`);
  }
  return latest;
}

function checkbookRequest(contract, fiscalYear) {
  const dataType = contract.data_type;
  if (dataType === "Spending") {
    // Product path: Contracts-then-Spending-by-contract_id (PIN is rejected on Spending).
    const sampleId = contract.probe_contract_id || "CT107120248803393";
    const criteria = `<criteria><name>contract_id</name><type>value</type><value>${sampleId}</value></criteria>`;
    return `<request><type_of_data>Spending</type_of_data><records_from>1</records_from>`
      + `<max_records>1</max_records><search_criteria>${criteria}</search_criteria></request>`;
  }
  const criteria = dataType === "Contracts"
    ? "<criteria><name>status</name><type>value</type><value>registered</value></criteria>"
      + "<criteria><name>category</name><type>value</type><value>expense</value></criteria>"
    : "";
  const year = fiscalYear ? `<criteria><name>fiscal_year</name><type>value</type><value>${fiscalYear}</value></criteria>` : "";
  // Contracts are not ordered by registration date. Bound each page.
  const limit = dataType === "Contracts" && contract.max_stale_days ? 100 : 1;
  return `<request><type_of_data>${dataType}</type_of_data><records_from>1</records_from>`
    + `<max_records>${limit}</max_records><search_criteria>${criteria}${year}</search_criteria></request>`;
}

async function fetchCheckbookPage(contract, fiscalYear) {
  const response = await labeledFetch(contract.id, "checkbook-api", contract.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/xml" },
    body: checkbookRequest(contract, fiscalYear),
  });
  if (!response.ok) throw new Error(`${contract.id}: HTTP ${response.status}`);
  const xml = await response.text();
  // The publisher sometimes returns a database connection diagnostic as
  // HTTP 200. Report an outage without copying infrastructure details.
  if (/^\s*SQLSTATE\[08006\]/i.test(xml)) {
    throw new Error(`${contract.id}: upstream_unavailable database connection failed`);
  }
  return xml;
}

// An unbounded-year search can report millions of matches but return the
// no-results message. Retry that contradiction only, using the same filter
// as the registered-expense warehouse collector. Never accept an empty page.
function contradictoryPage(xml) {
  return /<code>\s*1\s*<\/code>/.test(xml) && /<record_count>\s*[1-9]\d*\s*<\/record_count>/.test(xml)
    && !xml.includes("<transaction>");
}

// determinism-lint: inject clock callers can supply a fixed instant; live monitoring defaults to its observation time
export async function verifyCheckbook(contract, { now = Date.now() } = {}) {
  let xml = await fetchCheckbookPage(contract);
  const retry = contract.data_type === "Contracts" && contract.max_stale_days && contradictoryPage(xml);
  if (retry) {
    const observedAt = new Date(now);
    const fiscalYear = observedAt.getUTCFullYear() + (observedAt.getUTCMonth() >= 6 ? 1 : 0);
    xml = await fetchCheckbookPage(contract, fiscalYear);
    if (contradictoryPage(xml)) throw new Error(`${contract.id}: upstream_unavailable empty page despite matching records`);
  }
  if (!/<result>\s*success\s*<\/result>/.test(xml) || !/<transaction>[\s\S]*<\/transaction>/.test(xml)) {
    throw new Error(`${contract.id}: response is not a successful tabular XML result`);
  }
  const missing = contract.required_fields.filter((field) => !new RegExp(`<${field}(?:>|\\s)`).test(xml));
  if (missing.length) throw new Error(`${contract.id}: missing XML fields ${missing.join(", ")}`);
  if (contract.max_stale_days) {
    let date = -Infinity;
    let dated = 0;
    for (const [, transaction] of xml.matchAll(/<transaction>([\s\S]*?)<\/transaction>/g)) {
      const raw = transaction.match(/<prime_contract_registration_date>([^<]+)<\/prime_contract_registration_date>/)?.[1];
      const instant = parsePublisherInstant(raw);
      if (Number.isFinite(instant) && ageDays(instant) >= 0) {
        dated++;
        date = Math.max(date, instant);
      }
    }
    if (!Number.isFinite(date)) throw new Error(`${contract.id}: no contract registration freshness date`);
    const age = ageDays(date);
    if (age > contract.max_stale_days) {
      // A recent row proves activity. Absence proves nothing on a truncated
      // or partially dated page, so fail the monitor without alleging staleness.
      const total = Number(xml.match(/<record_count>\s*(\d+)\s*<\/record_count>/)?.[1]);
      if (retry || total !== dated) {
        throw new Error(`${contract.id}: registration freshness undetermined; incomplete bounded sample of ${dated} dated contracts`);
      }
      throw staleFinding(contract, {
        clockField: "prime_contract_registration_date",
        publisherAt: date,
        limitDays: contract.max_stale_days,
        kind: "newest registration in bounded sample",
        sampled: true,
      });
    }
  }
  return contract.data_type === "Spending"
    ? `${contract.data_type} (contract_id probe)`
    : contract.data_type;
}

async function verifyArcgis(contract) {
  const metadataResponse = await labeledFetch(contract.id, "metadata", `${contract.endpoint}?f=json`);
  if (!metadataResponse.ok) throw new Error(`${contract.id}: metadata HTTP ${metadataResponse.status}`);
  const metadata = await responseJson(metadataResponse, contract.id);
  if (metadata.type !== "Feature Layer") throw new Error(`${contract.id}: expected Feature Layer`);
  const fields = new Set((metadata.fields || []).map((field) => field.name));
  const missing = contract.required_fields.filter((field) => !fields.has(field));
  if (missing.length) throw new Error(`${contract.id}: missing fields ${missing.join(", ")}`);
  const edited = metadata.editingInfo?.lastEditDate;
  if (!Number.isFinite(edited)) throw new Error(`${contract.id}: no lastEditDate freshness timestamp`);
  const age = ageDays(edited);
  if (age > contract.max_stale_days) {
    throw staleFinding(contract, {
      clockField: "lastEditDate",
      publisherAt: edited,
      limitDays: contract.max_stale_days,
    });
  }
  const sample = new URL(`${contract.endpoint}/query`);
  sample.search = new URLSearchParams({
    where: "BBL IS NOT NULL",
    returnGeometry: "false",
    outFields: contract.required_fields.join(","),
    resultRecordCount: "1",
    f: "geojson",
  });
  const rowResponse = await labeledFetch(contract.id, "sample", sample.toString());
  const row = await responseJson(rowResponse, contract.id);
  if (!rowResponse.ok || row.type !== "FeatureCollection" || !row.features?.length) {
    throw new Error(`${contract.id}: source returned no tabular feature sample`);
  }
  return `${Math.max(0, Math.floor(age))}d old`;
}

const GEOSEARCH_UNAVAILABLE_RETRY = 1;
const GEOSEARCH_UNAVAILABLE_BACKOFF_MS = 400;
const GEOSEARCH_BODY_EXCERPT_LIMIT = 160;

/** Compact a response body so an unavailable finding stays readable in an issue. */
export function responseBodyExcerpt(text, limit = GEOSEARCH_BODY_EXCERPT_LIMIT) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "(empty)";
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`;
}

function upstreamUnavailableError(contractId, status, bodyText) {
  return new Error(
    `${contractId}: upstream_unavailable HTTP ${status} body=${responseBodyExcerpt(bodyText)}`,
  );
}

/**
 * GeoSearch has no publisher vintage; the live probe only checks reachability
 * and the FeatureCollection shape. A transient HTML/empty/gateway body is an
 * upstream outage, not schema drift — retry once, then record status + excerpt.
 */
export async function verifyGeosearch(contract, options = {}) {
  const url = new URL(contract.endpoint);
  url.searchParams.set("text", "City Hall New York NY");
  url.searchParams.set("size", "1");
  const retries = Number.isFinite(options.unavailableRetry)
    ? Math.max(0, options.unavailableRetry)
    : GEOSEARCH_UNAVAILABLE_RETRY;
  const backoffMs = Number.isFinite(options.unavailableBackoffMs)
    ? Math.max(0, options.unavailableBackoffMs)
    : GEOSEARCH_UNAVAILABLE_BACKOFF_MS;

  let lastUnavailable = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const response = await labeledFetch(contract.id, "geosearch", url.toString());
    const text = await response.text();
    let body;
    try {
      body = text.trim() ? JSON.parse(text) : null;
    } catch {
      body = undefined;
    }

    // Empty body, non-JSON (HTML gateway page), or non-2xx: upstream unavailable.
    if (body == null || typeof body !== "object" || Array.isArray(body) || !response.ok) {
      lastUnavailable = upstreamUnavailableError(contract.id, response.status, text);
      if (attempt < retries) {
        if (backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs * (attempt + 1)));
        continue;
      }
      throw lastUnavailable;
    }

    // JSON arrived: only then is a shape failure schema drift.
    if (!Array.isArray(body.features) || !body.features[0]?.properties?.label) {
      throw new Error(`${contract.id}: response has no feature label`);
    }
    if (!body.features[0].properties.borough) {
      throw new Error(`${contract.id}: response has no borough`);
    }
    return "availability and schema";
  }
  throw lastUnavailable || new Error(`${contract.id}: upstream_unavailable`);
}

function jsonHasField(body, field) {
  if (body == null) return false;
  if (Array.isArray(body)) {
    return body.some((row) => jsonHasField(row, field));
  }
  if (typeof body !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(body, field)) return true;
  if (body.attributes && Object.prototype.hasOwnProperty.call(body.attributes, field)) return true;
  if (body.data) {
    if (jsonHasField(body.data, field)) return true;
    if (body.data.attributes && Object.prototype.hasOwnProperty.call(body.data.attributes, field)) return true;
    // ZAP project payload uses dcp-* keys; map product field names loosely.
  }
  if (body.included && Array.isArray(body.included) && field === "actions") {
    return body.included.some((row) => row?.type === "actions");
  }
  if (body.included && Array.isArray(body.included) && field === "dispositions") {
    return body.included.some((row) => row?.type === "dispositions" || row?.type === "disposition");
  }
  if (field === "documents" && body.included) {
    return body.included.some((row) => Array.isArray(row?.attributes?.documents) && row.attributes.documents.length);
  }
  if (field === "project_id") {
    const id = body.data?.id || body.data?.attributes?.["dcp-name"] || body.id;
    return Boolean(id);
  }
  if (field === "public_status") {
    return Boolean(
      body.data?.attributes?.["dcp-publicstatus"]
      || body.data?.attributes?.public_status
      || body.public_status,
    );
  }
  for (const value of Object.values(body)) {
    if (value && typeof value === "object" && jsonHasField(value, field)) return true;
  }
  return false;
}

async function verifyAuthMachineEndpoint(contract, probeUrl) {
  const envName = contract.auth_token_env;
  const token = envName ? process.env[envName] : "";
  if (token) {
    const url = new URL(probeUrl);
    if (!url.searchParams.has("token")) url.searchParams.set("token", token);
    const response = await labeledFetch(contract.id, "machine-endpoint", url.toString(), {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`${contract.id}: authenticated machine endpoint HTTP ${response.status}`);
    }
    const type = response.headers.get("content-type") || "";
    if (!/json/i.test(type) && !/javascript|ecmascript|text\/plain/i.test(type)) {
      // Legistar returns JSON without always advertising it cleanly; accept body parse.
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new Error(`${contract.id}: authenticated machine endpoint is not JSON`);
    }
    if (Array.isArray(body)) {
      if (!body.length) throw new Error(`${contract.id}: authenticated machine endpoint returned empty array`);
    } else if (!body || typeof body !== "object") {
      throw new Error(`${contract.id}: authenticated machine endpoint returned unexpected body`);
    }
    return "authenticated machine endpoint reachable";
  }

  // No token in this environment: auth gate must still answer (403/401), never 404/DNS.
  const response = await labeledFetch(contract.id, "machine-endpoint", probeUrl, {
    headers: { Accept: "application/json" },
  });
  if (response.status === 401 || response.status === 403) {
    return "auth-gated machine endpoint reachable (token not configured in this environment)";
  }
  if (response.status === 404) {
    throw new Error(`${contract.id}: machine endpoint HTTP 404 (auth probe path is wrong or gone)`);
  }
  if (!response.ok) {
    throw new Error(`${contract.id}: machine endpoint HTTP ${response.status} without token`);
  }
  return "machine endpoint reachable without token";
}

async function verifyJsonMachineEndpoint(contract, probeUrl) {
  const response = await labeledFetch(contract.id, "machine-endpoint", probeUrl, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`${contract.id}: machine endpoint HTTP ${response.status}`);
  const body = await responseJson(response, `${contract.id} machine-endpoint`);
  for (const field of contract.required_fields || []) {
    if (!jsonHasField(body, field)) {
      throw new Error(`${contract.id}: machine JSON missing field ${field}`);
    }
  }
  if (contract.max_stale_days) {
    const lm = response.headers.get("last-modified");
    const parsed = lm ? Date.parse(lm) : NaN;
    if (Number.isFinite(parsed)) {
      const age = ageDays(parsed);
      if (age > contract.max_stale_days) {
        throw staleFinding(contract, {
          clockField: "last-modified",
          publisherAt: parsed,
          limitDays: contract.max_stale_days,
          kind: "machine endpoint",
        });
      }
      return `JSON machine endpoint · ${Math.max(0, Math.floor(age))}d old`;
    }
  }
  return "JSON machine endpoint reachable";
}

async function verifyJsDumpMachineEndpoint(contract, probeUrl) {
  const dataRes = await labeledFetch(contract.id, "machine-endpoint", probeUrl, { redirect: "follow" });
  if (!dataRes.ok) {
    // PASSPort Public (and similar) bot-block GitHub runner IPs on dataJs as well as HTML.
    // Product materialization still reaches them from the Worker — do not treat runner 403 as drift.
    if (dataRes.status === 403 && contract.egress_class === "bot_blocked") {
      return "known bot-blocked machine endpoint on CI runners; product worker materialization is the contract";
    }
    throw new Error(`${contract.id}: machine endpoint HTTP ${dataRes.status}`);
  }
  const dataType = dataRes.headers.get("content-type") || "";
  if (!/javascript|ecmascript|text\/plain|octet-stream/i.test(dataType) && !/json/i.test(dataType)) {
    // PASSPort often serves application/javascript; tolerate empty type if body looks like JS.
  }
  const body = await dataRes.text();
  if (body.length < 100) throw new Error(`${contract.id}: machine endpoint body too small`);
  for (const field of contract.required_fields || []) {
    // Row arrays are positional; field names appear in companion portal JS, not always in the dump.
    // Require at least one required join key string to appear as a sample cell for EPIN/PIN sources.
    if (field === "epin" && !/"[A-Z0-9]{6,}"/i.test(body.slice(0, 5000))) {
      throw new Error(`${contract.id}: machine dump does not look like a tabular EPIN array`);
    }
  }
  if (contract.max_stale_days) {
    const lm = dataRes.headers.get("last-modified");
    const parsed = lm ? Date.parse(lm) : NaN;
    if (Number.isFinite(parsed)) {
      const age = ageDays(parsed);
      if (age > contract.max_stale_days) {
        throw staleFinding(contract, {
          clockField: "last-modified",
          publisherAt: parsed,
          limitDays: contract.max_stale_days,
          kind: "machine dump",
        });
      }
      return `HTML + machine dump · ${Math.max(0, Math.floor(age))}d old`;
    }
  }
  return "machine dump reachable";
}

async function verifyMachineEndpoint(contract) {
  const probeUrl = resolveProbeEndpoint(contract);
  if (!probeUrl) throw new Error(`${contract.id}: missing machine endpoint`);

  if (contract.auth_token_env) {
    return verifyAuthMachineEndpoint(contract, probeUrl);
  }

  const format = contract.endpoint_format
    || (contract.endpoint && /\{[a-z_]+\}/i.test(contract.endpoint) ? "json-api" : null)
    || (/\.js(?:$|\?)/i.test(probeUrl) ? "js-dump" : null)
    || "json-api";

  if (format === "js-dump") return verifyJsDumpMachineEndpoint(contract, probeUrl);
  return verifyJsonMachineEndpoint(contract, probeUrl);
}

async function verifyLandingPage(contract) {
  const landingProbe = contract.landing_probe || "require";
  if (landingProbe === "skip" || landingProbe === "bot_blocked") {
    return null;
  }
  const response = await labeledFetch(contract.id, "landing-page", contract.landing_page, {
    redirect: "follow",
  });
  if (!response.ok) {
    if (response.status === 403 && landingProbe === "tolerate_bot_block") {
      return "landing bot-blocked (tolerated)";
    }
    throw new Error(`${contract.id}: landing page HTTP ${response.status}`);
  }
  const type = response.headers.get("content-type") || "";
  if (!type.includes("text/html")) throw new Error(`${contract.id}: expected manual HTML source`);
  return "landing reachable";
}

export async function verifyHtml(contract) {
  const landingProbe = contract.landing_probe || "require";
  const hasMachine = Boolean(resolveProbeEndpoint(contract));
  const notes = [];

  // Prefer machine endpoint when product uses one; landing is secondary and may be bot-blocked on CI.
  if (hasMachine) {
    notes.push(await verifyMachineEndpoint(contract));
    if (landingProbe === "require") {
      try {
        const landing = await verifyLandingPage(contract);
        if (landing) notes.push(landing);
      } catch (error) {
        // When the machine path the product uses is healthy, a runner-blocked landing
        // is not upstream drift — reclassify as a known CI egress issue.
        const msg = error?.message || String(error);
        if (/landing page HTTP 403/.test(msg)) {
          notes.push("landing bot-blocked on this runner (machine endpoint OK; not treated as drift)");
        } else {
          throw error;
        }
      }
    } else if (landingProbe === "bot_blocked") {
      notes.push("landing known bot-blocked; machine endpoint is the contract");
    }
    return notes.join(" · ");
  }

  if (landingProbe === "bot_blocked" || landingProbe === "skip") {
    return landingProbe === "bot_blocked"
      ? "known bot-blocked landing; no machine probe (product-side challenge handling)"
      : "landing probe skipped";
  }

  const landing = await verifyLandingPage(contract);
  return landing || "manual source reachable";
}

async function verifyRss(contract) {
  const response = await labeledFetch(contract.id, "rss-feed", contract.endpoint, { redirect: "follow" });
  if (!response.ok) throw new Error(`${contract.id}: feed HTTP ${response.status}`);
  const xml = await response.text();
  if (!/<rss[\s>]/i.test(xml) || !/<item>/i.test(xml)) {
    throw new Error(`${contract.id}: response is not an RSS feed with items`);
  }
  for (const field of contract.required_fields) {
    const re = new RegExp(`<${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^>]*>`, "i");
    if (!re.test(xml)) {
      throw new Error(`${contract.id}: feed is missing field <${field}>`);
    }
  }
  const lastBuildMatch = xml.match(/<lastBuildDate>([^<]+)<\/lastBuildDate>/i);
  const pubMatch = xml.match(/<pubDate>([^<]+)<\/pubDate>/i);
  const dateStr = (lastBuildMatch && lastBuildMatch[1]) || (pubMatch && pubMatch[1]);
  if (dateStr) {
    const parsed = Date.parse(dateStr.trim());
    if (Number.isFinite(parsed)) {
      const age = ageDays(parsed);
      if (age > contract.max_stale_days) {
        throw staleFinding(contract, {
          clockField: "feed publication date",
          publisherAt: parsed,
          limitDays: contract.max_stale_days,
          kind: "feed",
        });
      }
      return `${Math.max(0, Math.floor(age))}d old`;
    }
  }
  return "feed reachable, no parseable freshness date";
}

async function verifyDisabledMocs(contract) {
  const [configuredId, documentedId] = contract.legacy_dataset_ids;
  const [metadataResponse, configuredResponse, documentedResponse, landingResponse] = await Promise.all([
    labeledFetch(contract.id, "metadata", `https://data.cityofnewyork.us/api/views/${configuredId}`),
    labeledFetch(contract.id, "configured-resource", `https://data.cityofnewyork.us/resource/${configuredId}.json?$limit=1`),
    labeledFetch(contract.id, "documented-resource", `https://data.cityofnewyork.us/resource/${documentedId}.json?$limit=1`),
    labeledFetch(contract.id, "landing-page", contract.landing_page),
  ]);
  const [metadata, configuredBody, documentedBody, landing] = await Promise.all([
    responseJson(metadataResponse, contract.id),
    responseJson(configuredResponse, contract.id),
    responseJson(documentedResponse, contract.id),
    landingResponse.text(),
  ]);
  const result = classifyMocsFieldCase(
    metadata,
    { status: configuredResponse.status, body: configuredBody },
    { status: documentedResponse.status, body: documentedBody },
  );
  if (!result.configuredNonTabular || !result.documentedMissing) {
    throw new Error(`${contract.id}: retired dataset behavior changed; review the disabled contract`);
  }
  if (!landingResponse.ok || !/\.xlsx/i.test(landing)) {
    throw new Error(`${contract.id}: official page no longer exposes the documented spreadsheet publication`);
  }
  return "disabled field case confirmed";
}

function takeCsvRecord(records, row) {
  if (row.some((value) => value.trim() !== "")) {
    records.push(row.map((value) => value.trim()));
  }
}

/**
 * Complete CSV records only. A prefix cut mid-row is left unparsed.
 * When the body ended for real, the final row counts even without a trailing newline.
 */
function parseCompleteCsvRecords(text, needed, { finalize = false } = {}) {
  const records = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length && records.length < needed; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      takeCsvRecord(records, row);
      row = [];
      continue;
    }
    cell += ch;
  }
  if (finalize && !inQuotes && records.length < needed && (cell !== "" || row.length > 0)) {
    row.push(cell);
    takeCsvRecord(records, row);
  }
  return records;
}

async function readBoundedUtf8(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      text: new TextDecoder("utf-8").decode(bytes.subarray(0, maxBytes)),
      truncated: bytes.byteLength > maxBytes,
    };
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    const remain = maxBytes - total;
    if (value.byteLength > remain) {
      chunks.push(value.subarray(0, remain));
      total += remain;
      truncated = true;
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  if (total >= maxBytes) truncated = true;
  if (truncated) {
    try { await reader.cancel(); } catch { /* the prefix is already in hand */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8").decode(bytes), truncated };
}

/**
 * Live check for a published CSV. Reads a bounded prefix, requires every
 * declared column in the header, and requires one complete sample row.
 * Publisher freshness is the Last-Modified header, gated only when the
 * contract declares a positive staleness limit.
 */
export async function verifyCsv(contract, options = {}) {
  const probeUrl = resolveProbeEndpoint(contract) || contract.endpoint;
  if (!probeUrl) throw new Error(`${contract.id}: missing csv endpoint`);
  const response = await labeledFetch(contract.id, "csv", probeUrl, {
    redirect: "follow",
    headers: { Accept: "text/csv, text/plain, */*" },
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`${contract.id}: csv endpoint HTTP ${response.status}`);
  }
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (/text\/html|application\/(json|xml|pdf)|image\//.test(type)) {
    await response.body?.cancel?.().catch(() => {});
    const media = type.split(";")[0].trim() || "an unexpected content type";
    throw new Error(`${contract.id}: csv endpoint returned ${media}`);
  }
  let text;
  let truncated = false;
  try {
    const sample = await readBoundedUtf8(response, CSV_SAMPLE_BYTE_CAP);
    text = sample.text;
    truncated = sample.truncated;
  } catch (error) {
    throw new Error(`${contract.id}: csv sample fetch failed: ${error?.message || error}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) throw new Error(`${contract.id}: csv body is empty`);
  if (/^\uFEFF?\s*<!doctype html|^\s*<html[\s>]/i.test(text)) {
    throw new Error(`${contract.id}: csv endpoint returned text/html`);
  }
  const records = parseCompleteCsvRecords(text, 2, { finalize: !truncated });
  const header = records[0];
  if (!header?.length) throw new Error(`${contract.id}: csv has no header row`);
  const fields = new Set(header.filter(Boolean));
  const required = Array.isArray(contract.required_fields) ? contract.required_fields : [];
  if (!required.length) throw new Error(`${contract.id}: csv contract declares no columns`);
  const missing = required.filter((field) => !fields.has(field));
  if (missing.length) throw new Error(`${contract.id}: missing fields ${missing.join(", ")}`);
  const sample = records[1];
  if (!sample?.some((value) => value !== "")) {
    throw new Error(`${contract.id}: csv has no parsable sample row`);
  }

  const limit = freshnessLimit(contract);
  const declared = limit > 0;
  const publisherAt = Date.parse(response.headers.get("last-modified") || "");
  const clockBasis = contract.freshness_contract?.clock_basis;
  if (Number.isFinite(publisherAt)) {
    const age = ageDays(publisherAt);
    if (age < -2) throw new Error(`${contract.id}: Last-Modified is unexpectedly in the future`);
    options.onObservation?.({
      publisher_clock_basis: "Last-Modified",
      publisher_updated_at: new Date(publisherAt).toISOString(),
    });
    if (declared && age > limit) {
      throw staleFinding(contract, {
        clockField: "Last-Modified",
        publisherAt,
        limitDays: limit,
        kind: "csv",
      });
    }
    const ageText = `${Math.max(0, Math.floor(age))}d old (Last-Modified)`;
    return `csv · ${header.length} columns · sample row · ${ageText}`;
  }
  if (declared && clockBasis === "publisher_updated") {
    throw new Error(`${contract.id}: no Last-Modified freshness timestamp`);
  }
  return `csv · ${header.length} columns · sample row · publisher freshness not published`;
}

async function verifyXlsx(contract) {
  const probeUrl = resolveProbeEndpoint(contract) || contract.endpoint;
  if (!probeUrl) throw new Error(`${contract.id}: missing xlsx endpoint`);
  const response = await labeledFetch(contract.id, "machine-endpoint", probeUrl, {
    redirect: "follow",
    headers: {
      Accept: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/octet-stream",
    },
  });
  if (!response.ok) throw new Error(`${contract.id}: xlsx endpoint HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 5 * 1024 * 1024) {
    throw new Error(`${contract.id}: xlsx content-length exceeds 5MiB bound`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 5 * 1024 * 1024) {
    throw new Error(`${contract.id}: xlsx body exceeds 5MiB bound`);
  }
  if (bytes.byteLength < 4) throw new Error(`${contract.id}: xlsx body too small`);
  const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (!signature.startsWith("PK")) {
    throw new Error(`${contract.id}: xlsx endpoint did not return a ZIP/XLSX signature`);
  }
  return `xlsx workbook reachable (${bytes.byteLength} bytes)`;
}

export async function verifyLiveContract(contract, options = {}) {
  if (contract.kind === "socrata") return verifySocrata(contract, options);
  if (contract.kind === "checkbook") return verifyCheckbook(contract, options);
  if (contract.kind === "arcgis") return verifyArcgis(contract);
  if (contract.kind === "geosearch") return verifyGeosearch(contract, options);
  if (contract.kind === "html") return verifyHtml(contract);
  if (contract.kind === "rss") return verifyRss(contract);
  if (contract.kind === "xlsx") return verifyXlsx(contract);
  if (contract.kind === "csv") return verifyCsv(contract, options);
  if (contract.kind === "mocs-disabled") return verifyDisabledMocs(contract);
  throw new Error(`${contract.id}: no live verifier for ${contract.kind}`);
}

// The scheduled checkout has no generated awards files. Use one pinned
// dataset for both checks, without replacing any checkout bytes.
export async function withMonitorSnapshot(check, { hydrate = hydrateContractsAwardsRelease } = {}) {
  return withTempDir("monitor-snapshot", async (root) => {
    await hydrate({
      root, pinPath: join(ROOT, DEFAULT_PIN), disposableTree: true,
      datasetId: "ocp-awards-warehouse-lookup",
      mode: "live",
    });
    return check({ root });
  });
}

export async function verifySourceContracts({ live = false } = {}) {
  if (live) return withMonitorSnapshot((options) => checkContracts(true, options));
  return checkContracts(false);
}

async function checkContracts(live, snapshotOptions) {
  const registry = loadSourceContracts();
  const fixtures = loadSourceContractFixtures();
  const errors = [
    ...validateSourceContracts(registry, snapshotOptions),
    ...validateSourceContractFixtures(registry, fixtures),
    ...verifyCodeReferences(registry),
  ];
  const generated = checkGeneratedSourceFiles(snapshotOptions);
  errors.push(...generated.map((path) => `generated source doc is out of date: ${path}`));

  const coverage = awardCoverage(AWARD_SOURCE_REGISTRY);
  const aboContracts = registry.contracts
    .filter((contract) => contract.id.startsWith("abo-"))
    .map((contract) => contract.dataset_id)
    .sort();
  if (JSON.stringify(aboContracts) !== JSON.stringify(coverage.datasets)) {
    errors.push(`ABO contract datasets do not match the runtime registry: ${aboContracts.join(", ")}`);
  }

  const results = [];
  const findings = [];
  const observations = [];
  if (live && errors.length === 0) {
    const settled = await mapPool(registry.contracts, LIVE_CONCURRENCY, async (contract) => {
      try {
        let observation = null;
        const detail = await verifyLiveContract(contract, {
          onObservation: (value) => { observation = value; },
        });
        return { status: "fulfilled", value: { id: contract.id, detail, observation } };
      } catch (reason) {
        return { status: "rejected", reason };
      }
    });
    for (const result of settled) {
      if (result.status === "fulfilled") {
        results.push(result.value);
        if (result.value.observation) observations.push({ id: result.value.id, ...result.value.observation });
      }
      else {
        const reason = result.reason;
        const message = reason?.message || String(reason);
        // Never emit a bare "fetch failed" / "TypeError" line.
        errors.push(message.includes(":") ? message : `unknown-source: ${message}`);
        if (reason?.finding) findings.push(reason.finding);
      }
    }
  }
  return { errors, results, findings, observations, contracts: registry.contracts.length };
}

async function main() {
  // determinism-lint: allow external-data opt-in live monitor flag; CI check mode never passes --live
  const live = process.argv.includes("--live");
  const report = await verifySourceContracts({ live });
  for (const result of report.results) console.log(`ok ${result.id}: ${result.detail}`);
  for (const observation of report.observations) console.log(`observation ${JSON.stringify(observation)}`);
  if (report.errors.length) {
    for (const error of report.errors) console.error(`error ${error}`);
    // Machine-readable companion to each freshness error, so the scheduled
    // monitor records both clocks rather than re-parsing English prose.
    for (const finding of report.findings) console.error(`finding ${JSON.stringify(finding)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`source contracts valid (${report.contracts}, recorded fixtures${live ? " + live" : ""})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) await main();
