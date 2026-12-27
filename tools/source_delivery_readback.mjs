#!/usr/bin/env node
// Source-to-release-to-reader delivery readback across all ranked NYC sources
// (tracking alias: c84ce0e840f7e).
//
// Reconciles site/data/source_contracts.json against real typed consumers
// (data-plane R2 reader, verified funding relations, planned project evidence)
// and verifies record counts, key precision, freshness, restricted-field
// isolation, digest parity, and prior-generation rollback restoration.
//
// Only an accepted verified receipt may activate new facts; absent, invalid,
// and rollback generations isolate failures and preserve prior accepted facts.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  PINNED_COMPARISON,
  REQUIRED_ASSERTIONS,
  checkSourceInventoryCoverage,
} from "./check_source_inventory_coverage.mjs";
import { isRetiredAcquisitionPath, loadSourceContracts } from "./source_contracts.mjs";
import { readAgencyFundingLinks } from "./verify_procurement_relations.mjs";
import {
  PUBLISHER_MANIFEST_SCHEMA,
  groupScaForecasts,
  projectIcapLeads,
} from "../site/planned_project_evidence.mjs";
import {
  createChannelManifestLoader,
  handleDataPlaneRequest,
} from "../worker/src/lib/data_plane_origin.mjs";

export const READBACK_SCHEMA = "cityscroll.source-delivery-readback.v1";
export const READBACK_SCHEMA_V0 = "cityscroll.source-delivery-readback.v0";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

// Typed engine consumers for ranked additions whose source_contracts entries
// remain gated at the inventory level while their separate typed readers ship.
const TYPED_CONSUMER_MAP = Object.freeze({
  "sca-cip-forecast": Object.freeze({
    name: "planned-project-sca-forecasts",
    path: "site/planned_project_evidence.mjs",
    domain: "planned-projects",
    activates_publication: false,
  }),
  "sca-cap-forecast": Object.freeze({
    name: "planned-project-sca-forecasts",
    path: "site/planned_project_evidence.mjs",
    domain: "planned-projects",
    activates_publication: false,
  }),
  "icap-subcontracting-leads": Object.freeze({
    name: "planned-project-icap-leads",
    path: "site/planned_project_evidence.mjs",
    domain: "planned-projects",
    activates_publication: false,
  }),
  "dycd-contract-funding": Object.freeze({
    name: "verified-procurement-relations",
    path: "tools/verify_procurement_relations.mjs",
    domain: "procurement-relations",
    activates_publication: false,
  }),
});

const FIXTURE_CONSUMER_PREFIXES = Object.freeze([
  "test/",
  "tests/",
  "fixtures/",
  "worker/test/",
  "warehouse/fixtures/",
]);

const RESTRICTED_FIELD_KEYS = Object.freeze([
  "person_overlap",
  "restricted_review",
  "mocs_people",
  "home_address",
  "ssn",
  "personal_email",
  "principal_person_overlap",
]);

function sha256Hex(value) {
  return createHash("sha256")
    .update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest("hex");
}

function isFixtureOnlyPath(relPath) {
  const normalized = String(relPath || "").replace(/^\.\//, "");
  return FIXTURE_CONSUMER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function daysBetweenIso(fromIso, toIso) {
  const start = Date.parse(`${String(fromIso || "").slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${String(toIso || "").slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.floor((end - start) / 86_400_000);
}

function recordKeyOf(record) {
  if (!record || typeof record !== "object") return null;
  const candidate = record.id ?? record.request_id ?? record.registration_key ?? record.design_number ?? record.project_id ?? null;
  return candidate == null ? null : String(candidate).trim() || null;
}

function restrictedKeyInObject(obj) {
  if (!obj || typeof obj !== "object") return null;
  const text = JSON.stringify(obj);
  for (const key of RESTRICTED_FIELD_KEYS) {
    if (text.includes(`"${key}"`)) return key;
  }
  return null;
}

function duplicateRecordKeys(records) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE seen (k TEXT PRIMARY KEY)");
    const insert = db.prepare("INSERT OR IGNORE INTO seen (k) VALUES (?)");
    const duplicates = [];
    for (const row of records) {
      const key = recordKeyOf(row);
      if (!key) continue;
      const res = insert.run(key);
      if (res.changes === 0) duplicates.push(key);
    }
    return duplicates;
  } finally {
    db.close();
  }
}

export function normalizeReadbackDocument(doc) {
  if (!doc || typeof doc !== "object") {
    throw new Error("source delivery readback document is missing");
  }
  if (doc.schema === READBACK_SCHEMA_V0) {
    const sources = Array.isArray(doc.entries) ? doc.entries : (Array.isArray(doc.sources) ? doc.sources : []);
    return {
      schema: READBACK_SCHEMA,
      upgraded_from: READBACK_SCHEMA_V0,
      pin_revision: doc.pin_revision ?? null,
      data_revision: doc.data_revision ?? null,
      counts: doc.counts ?? null,
      assertions: Array.isArray(doc.assertions) ? [...doc.assertions] : [],
      sources,
    };
  }
  if (doc.schema !== READBACK_SCHEMA) {
    throw new Error(`unsupported source delivery readback schema: ${doc.schema}`);
  }
  return {
    schema: doc.schema,
    pin_revision: doc.pin_revision ?? null,
    data_revision: doc.data_revision ?? null,
    counts: doc.counts ?? null,
    assertions: Array.isArray(doc.assertions) ? [...doc.assertions] : [],
    sources: Array.isArray(doc.sources) ? doc.sources : [],
  };
}

export function verifyConsumerReadback({
  sourceId,
  expectedCount = null,
  servedPayload = null,
  expectedSha256 = null,
  actualSha256 = null,
  sourceAsOf = null,
  maxStaleDays = null,
  asOf = null,
  documentedExclusions = 0,
} = {}) {
  const problems = [];
  const label = sourceId || "(unknown source)";
  if (!servedPayload || typeof servedPayload !== "object") {
    problems.push(`${label}: consumer readback payload unavailable`);
    return { ok: false, source_id: label, record_count: 0, problems };
  }

  const leaked = restrictedKeyInObject(servedPayload);
  if (leaked) {
    problems.push(`${label}: leaked restricted field "${leaked}" in public readback`);
  }

  if (expectedSha256 && actualSha256 && expectedSha256 !== actualSha256) {
    problems.push(`${label}: incompatible digest (expected ${expectedSha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)})`);
  }

  if (maxStaleDays != null && sourceAsOf && asOf) {
    const ageDays = daysBetweenIso(sourceAsOf, asOf);
    if (ageDays != null && ageDays > Number(maxStaleDays)) {
      problems.push(`${label}: stale promotion (${ageDays}d exceeds max_stale_days=${maxStaleDays})`);
    }
  }

  const records = Array.isArray(servedPayload.records)
    ? servedPayload.records
    : (Array.isArray(servedPayload.rows) ? servedPayload.rows : []);

  const duplicates = duplicateRecordKeys(records);
  if (duplicates.length) {
    problems.push(`${label}: alias double-count detected on key(s) ${duplicates.join(", ")}`);
  }

  if (Number.isInteger(expectedCount)) {
    const accounted = records.length + (Number.isInteger(documentedExclusions) ? documentedExclusions : 0);
    if (accounted < expectedCount) {
      problems.push(`${label}: unexplained loss (readback ${records.length} + excluded ${documentedExclusions} < expected ${expectedCount})`);
    }
  }

  return {
    ok: problems.length === 0,
    source_id: label,
    record_count: records.length,
    duplicates,
    problems,
  };
}

function r2BucketFromLocalStore(store) {
  return {
    async get(key) {
      const bytes = await store.getBytes(key);
      if (!bytes) return null;
      return {
        body: bytes,
        async json() { return JSON.parse(bytes.toString("utf8")); },
        async text() { return bytes.toString("utf8"); },
      };
    },
  };
}

export async function readBackDataPlaneRelease({
  store,
  datasetId,
  servedPath,
  channel = "production",
  expectedCount = null,
  expectedSha256 = null,
  sourceAsOf = null,
  maxStaleDays = null,
  asOf = null,
} = {}) {
  const bucket = r2BucketFromLocalStore(store);
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: bucket,
  };
  const request = new Request(`https://cityscroll.org/${String(servedPath || "").replace(/^\/+/, "")}`);
  const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
  const response = await handleDataPlaneRequest(request, env, { loadChannel, groupLoadChannel: loadChannel });

  if (!response || response.status !== 200) {
    return {
      ok: false,
      status: "unavailable",
      reason: response ? `http_${response.status}` : "not_served",
      dataset_id: datasetId,
      served_path: servedPath,
      served_release: null,
      actual_sha256: null,
      record_count: 0,
      payload: null,
      problems: [`${datasetId}: release readback unavailable (${response ? `HTTP ${response.status}` : "not_served"})`],
    };
  }

  const rawText = await response.text();
  const actualSha256 = sha256Hex(rawText);
  const etag = String(response.headers.get("etag") || "").replaceAll('"', "");
  const servedRelease = response.headers.get("x-cityscroll-data-release") || null;
  let payload = null;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: "unavailable",
      reason: "invalid_json",
      dataset_id: datasetId,
      served_path: servedPath,
      served_release: servedRelease,
      actual_sha256: actualSha256,
      record_count: 0,
      payload: null,
      problems: [`${datasetId}: served payload is not valid JSON`],
    };
  }

  const verified = verifyConsumerReadback({
    sourceId: datasetId,
    expectedCount,
    servedPayload: payload,
    expectedSha256: expectedSha256 || etag || null,
    actualSha256,
    sourceAsOf: sourceAsOf || payload.source_as_of || null,
    maxStaleDays,
    asOf,
  });
  const problems = [...verified.problems];
  if (etag && etag !== actualSha256) {
    problems.push(`${datasetId}: incompatible digest between ETag ${etag.slice(0, 12)} and served body ${actualSha256.slice(0, 12)}`);
  }

  return {
    ok: problems.length === 0,
    status: problems.length === 0 ? "available" : "invalid",
    reason: problems.length === 0 ? null : problems[0],
    dataset_id: datasetId,
    served_path: servedPath,
    served_release: servedRelease,
    actual_sha256: actualSha256,
    record_count: verified.record_count,
    payload,
    problems,
  };
}

function validatePublisherManifest(manifest) {
  const problems = [];
  if (!manifest || typeof manifest !== "object") {
    return { ok: false, problems: ["publisher manifest is absent"] };
  }
  if (manifest.schema !== PUBLISHER_MANIFEST_SCHEMA) {
    problems.push(`publisher manifest schema mismatch: ${manifest.schema}`);
  }
  if (manifest.generation === "accepted" && manifest.activates_facts !== true) {
    problems.push("accepted publisher manifest must set activates_facts=true");
  }
  if (manifest.generation !== "accepted" && manifest.activates_facts === true) {
    problems.push("only an accepted publisher manifest may activate facts");
  }
  const inputs = manifest.inputs && typeof manifest.inputs === "object" ? manifest.inputs : {};
  for (const [key, entry] of Object.entries(inputs)) {
    const rows = Array.isArray(entry?.rows) ? entry.rows : [];
    const computed = sha256Hex(rows);
    if (entry?.sha256 && entry.sha256 !== computed) {
      problems.push(`${key}: incompatible digest in publisher manifest`);
    }
  }
  return { ok: problems.length === 0, problems };
}

function resolvePrimaryConsumer(registration) {
  const listed = Array.isArray(registration.consumers) ? registration.consumers : [];
  if (listed.length > 0) return listed[0];
  return TYPED_CONSUMER_MAP[registration.id] || null;
}

function contractExistsInRegistry(registry, contractId) {
  if (!contractId) return false;
  const contracts = Array.isArray(registry?.contracts) ? registry.contracts : [];
  return contracts.some((contract) => contract.id === contractId);
}

function evaluateRegistrationConsumer(registration, registry, rootDir) {
  const problems = [];
  const label = registration.id || "(missing id)";
  const consumer = resolvePrimaryConsumer(registration);
  if (!consumer || !consumer.path) {
    problems.push(`${label}: orphan registration with no consumer`);
  } else {
    if (isFixtureOnlyPath(consumer.path)) {
      problems.push(`${label}: fixture-only consumer path ${consumer.path} is not a production reader`);
    }
    if (!existsSync(path.join(rootDir, consumer.path)) && !isRetiredAcquisitionPath(consumer.path)) {
      problems.push(`${label}: consumer path missing ${consumer.path}`);
    }
  }
  if (registration.contract_id && !contractExistsInRegistry(registry, registration.contract_id)) {
    problems.push(`${label}: orphan registration references unknown contract ${registration.contract_id}`);
  }
  return { consumer, problems };
}

function evaluateTypedAddition(registration, { publisherManifest, fundingFixture, asOf }) {
  if (registration.id === "sca-cip-forecast" || registration.id === "sca-cap-forecast") {
    const inputKey = registration.id === "sca-cip-forecast" ? "sca_cip_forecast" : "sca_cap_forecast";
    const rows = Array.isArray(publisherManifest?.inputs?.[inputKey]?.rows)
      ? publisherManifest.inputs[inputKey].rows
      : [];
    const grouped = groupScaForecasts(rows);
    const check = verifyConsumerReadback({
      sourceId: registration.id,
      expectedCount: rows.length,
      servedPayload: { rows },
      expectedSha256: publisherManifest?.inputs?.[inputKey]?.sha256 || null,
      actualSha256: sha256Hex(rows),
      sourceAsOf: rows[0]?.source_updated_at || publisherManifest?.published_at || null,
      maxStaleDays: registration.freshness?.max_stale_days ?? null,
      asOf,
    });
    return {
      disposition: "typed-addition-verified",
      record_count: rows.length,
      grouped_count: grouped.length,
      release_ref: publisherManifest?.release_id ? `${publisherManifest.release_id}:${inputKey}` : `pinned:${registration.id}`,
      problems: check.problems,
    };
  }
  if (registration.id === "icap-subcontracting-leads") {
    const rows = Array.isArray(publisherManifest?.inputs?.icap_subcontracting_leads?.rows)
      ? publisherManifest.inputs.icap_subcontracting_leads.rows
      : [];
    const leads = projectIcapLeads(rows);
    const check = verifyConsumerReadback({
      sourceId: registration.id,
      expectedCount: rows.length,
      servedPayload: { rows: leads },
      expectedSha256: publisherManifest?.inputs?.icap_subcontracting_leads?.sha256 || null,
      actualSha256: sha256Hex(rows),
      sourceAsOf: rows[0]?.source_updated_at || publisherManifest?.published_at || null,
      maxStaleDays: registration.freshness?.max_stale_days ?? null,
      asOf,
    });
    return {
      disposition: "typed-addition-verified",
      record_count: leads.length,
      release_ref: publisherManifest?.release_id ? `${publisherManifest.release_id}:icap_subcontracting_leads` : `pinned:${registration.id}`,
      problems: check.problems,
    };
  }
  if (registration.id === "dycd-contract-funding") {
    if (!fundingFixture) {
      return {
        disposition: "gated-no-fixture",
        record_count: 0,
        release_ref: `pinned:${registration.id}`,
        problems: [],
      };
    }
    const funding = readAgencyFundingLinks(fundingFixture);
    if (funding.state !== "available") {
      return {
        disposition: "unavailable",
        record_count: 0,
        release_ref: `relations:${registration.id}@${fundingFixture.checkbookManifest?.as_of || "pinned"}`,
        problems: [`${registration.id}: verified funding reader unavailable (rejected=${funding.rejected_count})`],
      };
    }
    const check = verifyConsumerReadback({
      sourceId: registration.id,
      expectedCount: funding.rows.length,
      servedPayload: { records: funding.rows },
      sourceAsOf: fundingFixture.checkbookManifest?.as_of || funding.rows[0]?.source_as_of || null,
      maxStaleDays: registration.freshness?.max_stale_days ?? null,
      asOf,
    });
    return {
      disposition: "typed-addition-verified",
      record_count: funding.rows.length,
      release_ref: `relations:${registration.id}@${fundingFixture.checkbookManifest?.as_of || "pinned"}`,
      problems: check.problems,
    };
  }
  return null;
}

export function reconcileDeliveryReadback({
  registry = loadSourceContracts(),
  asOf = "2026-12-24",
  publisherManifest = null,
  fundingFixture = null,
  deliveries = [],
  rootDir = ROOT,
} = {}) {
  const inventory = checkSourceInventoryCoverage(registry);
  const problems = [...inventory.contract_errors, ...inventory.replay.problems];
  const registrations = Array.isArray(registry?.nyc_source_evidence?.registrations)
    ? registry.nyc_source_evidence.registrations
    : [];

  const deliveryMap = new Map((Array.isArray(deliveries) ? deliveries : []).map((d) => [d.dataset_id, d]));
  const sources = [];

  for (const reg of registrations) {
    const consumerCheck = evaluateRegistrationConsumer(reg, registry, rootDir);
    problems.push(...consumerCheck.problems);

    const delivery = deliveryMap.get(reg.id) || null;
    if (delivery && !delivery.ok) {
      problems.push(...(delivery.problems || [`${reg.id}: delivery readback failed`]));
    }

    const typed = evaluateTypedAddition(reg, { publisherManifest, fundingFixture, asOf });
    if (typed) problems.push(...typed.problems);

    const isRestricted = reg.id === "mocs-people-restricted" || reg.publisher?.kind === "restricted";
    const disposition = delivery?.ok
      ? "live-verified"
      : (typed?.disposition || (reg.entry_status === "live" ? "live-verified" : `held-${reg.entry_status}`));
    const releaseRef = delivery?.served_release
      || typed?.release_ref
      || `contract:${reg.contract_id || reg.id}@${registry.nyc_source_evidence?.import_receipt?.data_revision?.slice(0, 12) || "pinned"}`;

    sources.push({
      id: reg.id,
      publisher_id: reg.publisher_id ?? null,
      contract_id: reg.contract_id ?? null,
      relation: reg.relation,
      entry_status: reg.entry_status,
      disposition,
      restricted_isolated: isRestricted,
      activates: reg.entry_status === "live",
      release_ref: releaseRef,
      record_count: delivery?.record_count ?? typed?.record_count ?? null,
      consumer: consumerCheck.consumer
        ? { name: consumerCheck.consumer.name, path: consumerCheck.consumer.path }
        : null,
    });
  }

  const receipt = registry.nyc_source_evidence?.import_receipt || {};
  const facts = sources.filter((s) => s.activates);
  const readback = {
    schema: READBACK_SCHEMA,
    status: problems.length === 0 ? "available" : "invalid",
    as_of: asOf,
    pin_revision: receipt.pin_revision ?? PINNED_COMPARISON.pin_revision,
    data_revision: receipt.data_revision ?? PINNED_COMPARISON.data_revision,
    counts: receipt.counts ?? { ...PINNED_COMPARISON.counts },
    assertions: Array.isArray(receipt.assertions) ? [...receipt.assertions] : [...REQUIRED_ASSERTIONS],
    activated: problems.length === 0 && inventory.replay.activated === true,
    sources,
    content_sha256: sha256Hex(sources),
  };

  return {
    ok: problems.length === 0,
    problems,
    facts,
    readback,
  };
}

export function replayDeliveryGeneration({
  registry = loadSourceContracts(),
  generation = "accepted",
  publisherManifest = null,
  fundingFixture = null,
  previous = null,
  asOf = "2026-12-24",
  rootDir = ROOT,
} = {}) {
  if (generation === "rollback") {
    const restored = previous?.generation === "accepted" ? previous.facts : null;
    return {
      available: Boolean(restored),
      generation: "rollback",
      activated: false,
      facts: restored,
      isolated: restored ? [] : [{ reason: "rollback without accepted prior generation" }],
      problems: [],
      readback: {
        schema: READBACK_SCHEMA,
        status: restored ? "available" : "unavailable",
        generation: "rollback",
        restored: Boolean(restored),
        pin_revision: previous?.readback?.pin_revision ?? null,
        sources: previous?.readback?.sources ?? [],
      },
    };
  }

  if (generation === "absent" || !publisherManifest) {
    return {
      available: false,
      generation: "absent",
      activated: false,
      facts: previous?.facts ?? null,
      isolated: [],
      problems: [],
      readback: {
        schema: READBACK_SCHEMA,
        status: "unavailable",
        generation: "absent",
        activated: false,
        pin_revision: null,
        sources: [],
      },
    };
  }

  const manifestCheck = validatePublisherManifest(publisherManifest);
  const reconciled = reconcileDeliveryReadback({
    registry,
    asOf,
    publisherManifest,
    fundingFixture,
    rootDir,
  });
  const allProblems = [...manifestCheck.problems, ...reconciled.problems];

  if (generation === "invalid" || !manifestCheck.ok || !reconciled.ok) {
    return {
      available: false,
      generation: "invalid",
      activated: false,
      facts: previous?.facts ?? null,
      isolated: [{ reason: allProblems[0] || "invalid generation", problems: allProblems }],
      problems: allProblems,
      readback: {
        ...reconciled.readback,
        status: "unavailable",
        generation: "invalid",
        activated: false,
      },
    };
  }

  return {
    available: true,
    generation: "accepted",
    activated: true,
    facts: reconciled.facts,
    isolated: [],
    problems: [],
    readback: {
      ...reconciled.readback,
      generation: "accepted",
      activated: true,
    },
  };
}

export function checkSourceDeliveryReadback({
  registry = loadSourceContracts(),
  asOf = "2026-12-24",
  publisherManifest = null,
  fundingFixture = null,
  deliveries = [],
  rootDir = ROOT,
} = {}) {
  return reconcileDeliveryReadback({
    registry,
    asOf,
    publisherManifest,
    fundingFixture,
    deliveries,
    rootDir,
  });
}

function main() {
  try {
    const result = checkSourceDeliveryReadback();
    process.stdout.write(`${JSON.stringify({
      ok: result.ok,
      problems: result.problems,
      readback: result.readback,
    })}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`Source delivery readback unavailable. ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
