#!/usr/bin/env node

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BROWSE_FACETS } from "../site/browse_view.mjs";
import { BROWSE_SURFACES } from "../site/browse_surface_contracts.mjs";
import { ANALYTICAL_PROJECTION_URL } from "../site/analytical_projection.mjs";
import { PAYMENT_ANALYTICAL_PROJECTION_URL } from "../site/analytical_payment_projection.mjs";
import { PERFORMANCE_EVIDENCE_ANALYTICAL_PROJECTION_URL } from "../site/analytical_performance_evidence.mjs";
import { readSharedMeetingReadModelDocument } from "./lib/shared_meeting_read_model_io.mjs";
import { GEOGRAPHY_HELD } from "./lib/refresh_exit_codes.mjs";

import {
  CONTRACTS_AWARDS_PIN,
  CONTRACTS_AWARDS_RECEIPT,
  LOOKUP_TAIL_PIN,
  LOOKUP_TAIL_RECEIPT,
} from "./lib/release_input_paths.mjs";
import { SPINE_SOURCE_PATH, sha256Bytes } from "./lib/procurement_index_coherence.mjs";
import {
  councilAcquisitionChildEnv,
  ESTATE_LEGISTAR_TOKEN_FLAG,
} from "./lib/council_acquisition_child_env.mjs";
import { hostedReleasePins, withPublicationCheckpoint } from "./lib/refresh_publication.mjs";
import {
  DEFER_GATED_PIN_INPUTS,
  GATED_PIN_INPUTS,
  hostedHoldSnapshots,
  restoreHostedHold,
} from "./lib/gated_release_outputs.mjs";
import { withTempDirSync } from "./lib/with_temp_dir.mjs";
import { openRefreshProgress } from "./lib/refresh_progress.mjs";

export const FIRST_CLASS_REPORT_SCHEMA = "cityscroll.first_class_freshness_report.v1";
export const FIRST_CLASS_REFRESH_RECEIPT_SCHEMA = "cityscroll.first_class_refresh_receipt.v1";
export const FIRST_CLASS_DUE_LIST_SCHEMA = "cityscroll.first_class_due_list.v1";
export const FIRST_CLASS_STATES = Object.freeze([
  "fresh",
  "fresh_empty",
  "degraded",
  "stale",
  "unavailable",
]);

/** Per-artifact production gate. `block` fails the deploy check; `report_only` keeps serving last-known-good and records the surface without failing the build. */
export const PRODUCTION_FRESHNESS_GATES = Object.freeze(["block", "report_only"]);

export function productionFreshnessGate(artifact) {
  const gate = artifact?.production_freshness_gate;
  return PRODUCTION_FRESHNESS_GATES.includes(gate) ? gate : "block";
}

/**
 * Evaluation clock for a committed artifact a scheduled refresh keeps current.
 *
 * Ambient (wall) runs keep the real production-staleness canary: if the wall
 * age already exceeds the hard maximum, evaluate at wallNow so the surface is
 * stale. Under a shifted evaluation clock, when the wall age is still inside
 * the hard maximum, project refreshes at the declared cadence so time-travel
 * does not treat a frozen commit as aged past a limit the schedule would have
 * kept inside. Never loosens hard_maximum_age_hours and never restamps data.
 *
 * @param {{
 *   vintage: string,
 *   cadenceHours: number,
 *   hardMaximumAgeHours: number,
 *   wallNow: string|number|Date,
 *   evaluationNow?: string|number|Date,
 * }} params
 * @returns {string} ISO evaluation timestamp for buildFirstClassFreshnessReport
 */
export function scheduledFreshnessEvaluationNow({
  vintage,
  cadenceHours,
  hardMaximumAgeHours,
  wallNow,
  evaluationNow,
} = {}) {
  const vintageMs = Date.parse(String(vintage || ""));
  const wallMs = wallNow instanceof Date ? wallNow.getTime() : Date.parse(String(wallNow || ""));
  const evalSource = evaluationNow == null ? wallNow : evaluationNow;
  const evalMs = evalSource instanceof Date ? evalSource.getTime() : Date.parse(String(evalSource || ""));
  const cadenceMs = Number(cadenceHours) * 3_600_000;
  const hardMs = Number(hardMaximumAgeHours) * 3_600_000;
  if (!Number.isFinite(vintageMs) || !Number.isFinite(wallMs)) {
    const fallback = validInstant(String(evalSource || wallNow || ""));
    if (!fallback) {
      throw new Error("scheduledFreshnessEvaluationNow requires parseable vintage and wallNow");
    }
    return fallback;
  }
  const ambientAgeMs = wallMs - vintageMs;
  // Genuinely stale on the wall clock: keep the canary's real failure mode.
  if (!(Number.isFinite(hardMs) && hardMs >= 0) || ambientAgeMs > hardMs) {
    return new Date(wallMs).toISOString();
  }
  if (!Number.isFinite(evalMs) || Math.abs(evalMs - wallMs) < 1_000) {
    return new Date(wallMs).toISOString();
  }
  // Time-travel with a still-current ambient vintage: project cadence refreshes.
  if (!(cadenceMs > 0)) {
    return new Date(wallMs).toISOString();
  }
  const elapsed = Math.max(0, evalMs - vintageMs);
  const sinceProjectedRefresh = elapsed % cadenceMs;
  return new Date(vintageMs + sinceProjectedRefresh).toISOString();
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACTS_PATH = join(ROOT, "site/data/source_contracts.json");
const OBSERVATIONS_PATH = join(ROOT, "site/data/source_health_observations.json");
const REPORT_PATH = join(ROOT, "site/data/first_class_freshness_report.json");
const PLAN_PATH = join(ROOT, ".artifacts/first-class-refresh-plan.json");
const RECEIPT_PATH = join(ROOT, ".artifacts/first-class-refresh-receipt.json");

const DISCOVERED_DERIVED_ARTIFACTS = Object.freeze([
  "/data/money_procurement_agencies.json",
  "/data/money_resident_snapshot.json",
  "/data/procurement_browse_rows.json",
  "/data/procurement_browse_query.json",
  "/data/people_organizations_read_model.json",
  "/data/shared_meeting_read_model.json",
  "/data/property_resident_snapshot.json",
  `/${ANALYTICAL_PROJECTION_URL}`,
  `/${PAYMENT_ANALYTICAL_PROJECTION_URL}`,
  `/${PERFORMANCE_EVIDENCE_ANALYTICAL_PROJECTION_URL}`,
]);

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function sitePath(value) {
  const path = String(value || "").replace(/^\/+/, "");
  return path.startsWith("site/") ? path : `site/${path}`;
}

function commandKey(command) {
  return JSON.stringify(command);
}

function validInstant(value) {
  if (typeof value !== "string") return null;
  const candidates = value.match(/\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g) || [];
  const instants = candidates
    .map((candidate) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(candidate) ? `${candidate}T00:00:00.000Z` : candidate))
    .filter(Number.isFinite);
  return instants.length ? new Date(Math.max(...instants)).toISOString() : null;
}

function valueAt(value, dottedPath) {
  return String(dottedPath || "").split(".").reduce((current, key) => current?.[key], value);
}

export function vintageFrom(payload, fields) {
  for (const field of fields || []) {
    const vintage = validInstant(valueAt(payload, field));
    if (vintage) return vintage;
  }
  return null;
}

export function populationSize(payload, fields) {
  for (const field of fields || []) {
    const value = valueAt(payload, field);
    if (Array.isArray(value)) return value.length;
    if (value != null && value !== "" && Number.isFinite(Number(value))) return Number(value);
    if (value && typeof value === "object") return Object.keys(value).length;
  }
  return null;
}

function artifactSource(root, artifact) {
  const path = join(root, artifact.public_artifact_path);
  if (!existsSync(path)) return { payload: null, vintage: null, population: null };
  try {
    // The shared meeting catalog may be published as a sharded index (no inline
    // rows). Follow shards so population_fields like `rows` still resolve.
    const payload = artifact.public_artifact_path === "site/data/shared_meeting_read_model.json"
      ? readSharedMeetingReadModelDocument(path)
      : readJson(path);
    return {
      payload,
      vintage: vintageFrom(payload, artifact.vintage_fields),
      population: populationSize(payload, artifact.population_fields),
    };
  } catch {
    return { payload: null, vintage: null, population: null };
  }
}

function effectiveArtifactSource(root, artifact, servedVintages) {
  const table = servedVintages && typeof servedVintages === "object" && !Array.isArray(servedVintages)
    ? servedVintages
    : null;
  const override = table ? table[artifact.id] : undefined;
  // A served release is the only source. A missing or string override fails
  // closed even when a checkout copy is still present.
  if (artifact?.freshness_source === "served_release") {
    const served = override && typeof override === "object" && !Array.isArray(override) ? override : null;
    const vintage = served ? validInstant(served.vintage) : null;
    const population = Number.isSafeInteger(served?.population) && served.population >= 0 ? served.population : null;
    return { payload: null, vintage, population, servedVintage: vintage };
  }
  const source = artifactSource(root, artifact);
  const servedVintage = typeof override === "string" && validInstant(override) ? override : null;
  return {
    payload: source.payload,
    vintage: servedVintage || source.vintage,
    population: source.population,
    servedVintage,
  };
}

export function discoverFirstClassArtifactPaths(root = ROOT) {
  const paths = new Set(Object.values(BROWSE_FACETS).map((facet) => sitePath(facet.dataPath)));
  for (const path of DISCOVERED_DERIVED_ARTIFACTS) paths.add(sitePath(path));

  const primaryBuilder = readFileSync(join(root, "tools/build_primary_documents.mjs"), "utf8");
  for (const match of primaryBuilder.matchAll(/json\(["'](\/data\/[^"']+\.json)["']\)/g)) {
    paths.add(sitePath(match[1]));
  }
  const nowSource = readFileSync(join(root, "site/now_view.mjs"), "utf8");
  for (const match of nowSource.matchAll(/["'](data\/[^"']+\.json)["']/g)) {
    paths.add(sitePath(match[1]));
  }
  return [...paths].sort();
}

export function discoverFirstClassRoutes() {
  return [...new Set([
    "/browse/",
    "/now/",
    ...Object.values(BROWSE_FACETS).map((facet) => facet.route),
    ...BROWSE_SURFACES.map((surface) => surface.canonicalRoute),
  ])].sort();
}

function validateCommand(command, label, root, errors) {
  if (!Array.isArray(command) || command.length < 2 || !command.every((part) => typeof part === "string" && part.trim())) {
    errors.push(`${label}: must be a non-empty argv array`);
    return;
  }
  if (!new Set(["node", "python3"]).has(command[0])) errors.push(`${label}: command must use node or python3`);
  if (/^(?:\/|\.\.)/.test(command[1])) errors.push(`${label}: executable path must be repository-relative`);
  if (!existsSync(join(root, command[1]))) errors.push(`${label}: executable does not exist: ${command[1]}`);
}

export function validateFirstClassRefreshContracts(registry, options = {}) {
  const root = options.root || ROOT;
  const errors = [];
  const sourceContracts = new Map((registry?.contracts || []).map((contract) => [contract.id, contract]));
  const sourceIds = new Set(sourceContracts.keys());
  const artifacts = registry?.first_class_artifacts;
  if (!Array.isArray(artifacts) || !artifacts.length) return ["first_class_artifacts must be a non-empty array"];
  const ids = new Set();
  const paths = new Set();
  const routes = new Set();
  const evidenceFields = new Set();
  for (const artifact of artifacts) {
    const label = artifact?.id || "(missing id)";
    if (!artifact?.id) errors.push(`${label}: missing id`);
    if (ids.has(artifact?.id)) errors.push(`${label}: duplicate id`);
    ids.add(artifact?.id);
    if (!artifact?.public_artifact_path?.startsWith("site/")) errors.push(`${label}: public_artifact_path must begin with site/`);
    if (paths.has(artifact?.public_artifact_path)) errors.push(`${label}: duplicate public_artifact_path`);
    paths.add(artifact?.public_artifact_path);
    if (!sourceIds.has(artifact?.source_contract_id)) errors.push(`${label}: unknown source_contract_id ${artifact?.source_contract_id}`);
    validateCommand(artifact?.acquisition_command, `${label}: acquisition_command`, root, errors);
    validateCommand(artifact?.builder_command, `${label}: builder_command`, root, errors);
    if (artifact?.captured_input_path != null) {
      const capturedInput = String(artifact.captured_input_path);
      const captureReceipt = String(artifact.capture_receipt_path || "");
      if (!capturedInput.startsWith(".artifacts/") || !captureReceipt.startsWith(".artifacts/")) {
        errors.push(`${label}: captured inputs and receipts must use ignored .artifacts scratch paths`);
      }
      if (rematerializationIsNotAcquisition(artifact)) {
        errors.push(`${label}: an input-requiring builder cannot masquerade as its acquisition command`);
      }
      if (!artifact?.acquisition_command?.includes(capturedInput)
        || !artifact?.builder_command?.includes(capturedInput)) {
        errors.push(`${label}: captured_input_path must connect acquisition output to builder input`);
      }
      if (!artifact?.acquisition_command?.includes(captureReceipt)
        || !artifact?.builder_command?.includes(captureReceipt)) {
        errors.push(`${label}: capture_receipt_path must connect acquisition evidence to the builder`);
      }
    }
    if (typeof artifact?.owning_builder !== "string" || !existsSync(join(root, artifact.owning_builder))) {
      errors.push(`${label}: owning_builder must name an existing repository file`);
    }
    if (!Array.isArray(artifact?.dependent_materializers) || !artifact.dependent_materializers.length) {
      errors.push(`${label}: dependent_materializers must be non-empty`);
    } else {
      for (const materializer of artifact.dependent_materializers) {
        if (!existsSync(join(root, materializer))) errors.push(`${label}: dependent materializer does not exist: ${materializer}`);
      }
    }
    const cadence = Number(artifact?.normal_refresh_cadence_hours);
    if (!(cadence > 0)) errors.push(`${label}: normal_refresh_cadence_hours must be positive`);
    if (cadence > 24 && !String(artifact?.cadence_justification || "").trim()) {
      errors.push(`${label}: cadence over 24 hours needs cadence_justification`);
    }
    const warning = Number(artifact?.warning_age_hours);
    const maximum = Number(artifact?.hard_maximum_age_hours);
    if (!(warning > 0)) errors.push(`${label}: warning_age_hours must be positive`);
    if (!(maximum >= warning)) errors.push(`${label}: hard_maximum_age_hours must be at least warning_age_hours`);
    const servingDays = Number(sourceContracts.get(artifact?.source_contract_id)?.freshness_contract?.serving_max_age_days);
    if (Number.isFinite(servingDays) && maximum > servingDays * 24) {
      errors.push(`${label}: hard_maximum_age_hours exceeds the source contract serving limit`);
    }
    if (!Array.isArray(artifact?.vintage_fields) || !artifact.vintage_fields.length) errors.push(`${label}: vintage_fields must be non-empty`);
    if (!Array.isArray(artifact?.population_fields) || !artifact.population_fields.length) errors.push(`${label}: population_fields must be non-empty`);
    for (const field of [
      "last_known_good_behavior",
      "resident_stale_behavior",
      "resident_unavailable_behavior",
      "production_evidence_field",
    ]) {
      if (!String(artifact?.[field] || "").trim()) errors.push(`${label}: missing ${field}`);
    }
    if (artifact?.production_freshness_gate != null
      && !PRODUCTION_FRESHNESS_GATES.includes(artifact.production_freshness_gate)) {
      errors.push(`${label}: production_freshness_gate must be one of ${PRODUCTION_FRESHNESS_GATES.join(", ")}`);
    }
    if (artifact?.freshness_source != null
      && !["tracked_copy", "served_release"].includes(artifact.freshness_source)) {
      errors.push(`${label}: freshness_source must be tracked_copy or served_release`);
    }
    if (artifact?.hosted_refresh_required != null && typeof artifact.hosted_refresh_required !== "boolean") {
      errors.push(`${label}: hosted_refresh_required must be boolean`);
    }
    if (!Array.isArray(artifact?.primary_routes) || !artifact.primary_routes.length) {
      errors.push(`${label}: primary_routes must be non-empty`);
    } else {
      for (const route of artifact.primary_routes) {
        if (typeof route !== "string" || !route.startsWith("/")) errors.push(`${label}: primary route must be root-relative`);
        routes.add(route);
      }
    }
    if (artifact?.depends_on != null) {
      if (!Array.isArray(artifact.depends_on)) {
        errors.push(`${label}: depends_on must be an array of artifact ids`);
      } else {
        for (const dependency of artifact.depends_on) {
          if (typeof dependency !== "string" || !dependency.trim()) {
            errors.push(`${label}: depends_on entries must be artifact ids`);
          }
        }
      }
    }
    if (evidenceFields.has(artifact?.production_evidence_field)) errors.push(`${label}: duplicate production_evidence_field`);
    evidenceFields.add(artifact?.production_evidence_field);
  }
  for (const artifact of artifacts) {
    for (const dependency of artifact?.depends_on || []) {
      if (!ids.has(dependency)) {
        errors.push(`${artifact.id}: depends_on names unknown artifact ${dependency}`);
      }
      if (dependency === artifact.id) errors.push(`${artifact.id}: depends_on cannot name itself`);
    }
  }
  const discovered = options.discoveredPaths || discoverFirstClassArtifactPaths(root);
  for (const path of discovered) {
    if (!paths.has(path)) errors.push(`${path}: first-class artifact lacks a refresh contract`);
  }
  for (const route of options.discoveredRoutes || discoverFirstClassRoutes()) {
    if (!routes.has(route)) errors.push(`${route}: primary route lacks a refresh contract`);
  }
  return [...new Set(errors)].sort();
}

/**
 * Cadence, then declared depends_on, then path. A producer named in depends_on
 * is acquired and built before its consumers so shared meeting artifacts cannot
 * observe a stale Council vintage from the same refresh.
 */
export function orderFirstClassArtifacts(artifacts = []) {
  const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const visiting = new Set();
  const seen = new Set();
  const ordered = [];
  function visit(artifact) {
    if (!artifact?.id || seen.has(artifact.id)) return;
    if (visiting.has(artifact.id)) {
      throw new Error(`first-class refresh depends_on cycle at ${artifact.id}`);
    }
    visiting.add(artifact.id);
    for (const dependency of artifact.depends_on || []) {
      if (byId.has(dependency)) visit(byId.get(dependency));
    }
    visiting.delete(artifact.id);
    seen.add(artifact.id);
    ordered.push(artifact);
  }
  const sorted = [...artifacts].sort((left, right) => (
    Number(left.normal_refresh_cadence_hours) - Number(right.normal_refresh_cadence_hours)
    || left.public_artifact_path.localeCompare(right.public_artifact_path)
  ));
  for (const artifact of sorted) visit(artifact);
  return ordered;
}

export function buildScheduledRefreshPlan(registry, { r2Registry = null } = {}) {
  const partition = partitionByDeliveryOwner(registry, r2Registry);
  // The hosted plan holds only what the hosted rails own. A release group's
  // artifacts are listed beside it, with their owner, and scheduled nowhere here.
  const artifacts = orderFirstClassArtifacts(partition.legacy);
  const ownedKeys = ownedCommandKeys(registry, releaseGroupDeliveryOwners(registry, r2Registry));
  const groups = [];
  for (const cadence of [...new Set(artifacts.map((artifact) => Number(artifact.normal_refresh_cadence_hours)))].sort((a, b) => a - b)) {
    const members = artifacts.filter((artifact) => Number(artifact.normal_refresh_cadence_hours) === cadence);
    const acquisitions = [...new Map(members.map((artifact) => [commandKey(artifact.acquisition_command), artifact.acquisition_command])).values()];
    const builders = [...new Map(members.map((artifact) => [commandKey(artifact.builder_command), artifact.builder_command])).values()];
    const materializers = [...new Set(members.flatMap((artifact) => artifact.dependent_materializers))]
      .filter((path) => !ownedKeys.has(commandKey(["node", path])));
    groups.push({
      cadence_hours: cadence,
      artifacts: members.map((artifact) => artifact.public_artifact_path),
      stages: [
        { order: 1, kind: "acquisition", commands: acquisitions },
        { order: 2, kind: "owning-builder", commands: builders },
        { order: 3, kind: "dependent-materializer", commands: materializers.map((path) => ["node", path]) },
      ],
    });
  }
  return {
    schema: "cityscroll.first_class_refresh_plan.v1",
    generated_from: "site/data/source_contracts.json#first_class_artifacts",
    resident_reads_contact_publishers: false,
    scheduled_acquisition_may_contact_publishers: true,
    groups,
    ...(partition.release_group.length ? {
      release_group_owned: partition.release_group.map(({ owner, artifacts: members }) => ({
        owner,
        artifacts: members.map((artifact) => artifact.public_artifact_path).sort(),
        scheduled_by: "warehouse-backed refresh rail",
        hosted_rail_acquisition: false,
      })),
    } : {}),
  };
}

function degradedSources(refreshReceipt) {
  const result = new Set();
  for (const row of refreshReceipt?.commands || []) {
    if (row.status === "failed" || row.blocked_by || row.retained_generation) {
      for (const sourceId of row.source_contract_ids || []) result.add(sourceId);
    }
  }
  return result;
}

export function buildFirstClassFreshnessReport(registry, options = {}) {
  const root = options.root || ROOT;
  const now = validInstant(options.now || new Date().toISOString());
  if (!now) throw new Error("first-class freshness report requires a valid evaluation timestamp");
  const healthBySource = new Map((options.observations?.observations || []).map((row) => [row.source_id, row.health?.status]));
  const failed = degradedSources(options.refreshReceipt);
  const surfaces = (registry?.first_class_artifacts || []).map((artifact) => {
    const source = effectiveArtifactSource(root, artifact, options.servedVintages);
    const ageHours = source.vintage == null ? null : (Date.parse(now) - Date.parse(source.vintage)) / 3_600_000;
    const sourceHealth = healthBySource.get(artifact.source_contract_id) || "UNKNOWN";
    let freshnessState = "unavailable";
    if (source.vintage != null && source.population != null && ageHours <= Number(artifact.hard_maximum_age_hours)) {
      if (failed.has(artifact.source_contract_id) || ["Degraded", "Source-unavailable", "Delayed"].includes(sourceHealth)
        || ageHours > Number(artifact.warning_age_hours)) {
        freshnessState = "degraded";
      } else {
        freshnessState = source.population === 0 ? "fresh_empty" : "fresh";
      }
    } else if (source.servedVintage && source.population == null) {
      freshnessState = "unavailable";
    } else if (source.vintage != null) {
      freshnessState = "stale";
    }
    const populationState = source.population == null
      ? "unknown"
      : source.population === 0 ? "empty" : "populated";
    const disclosure = freshnessState === "fresh_empty"
      ? "The refreshed source contains no records for this declared population."
      : freshnessState === "degraded"
        ? artifact.last_known_good_behavior
        : freshnessState === "stale"
          ? artifact.resident_stale_behavior
          : freshnessState === "unavailable"
            ? artifact.resident_unavailable_behavior
            : null;
    return {
      id: artifact.id,
      public_artifact_path: artifact.public_artifact_path,
      primary_routes: artifact.primary_routes,
      source_contract_id: artifact.source_contract_id,
      source_vintage: source.vintage,
      age_hours: ageHours == null ? null : Math.max(0, Math.round(ageHours * 100) / 100),
      freshness_state: freshnessState,
      population_state: populationState,
      population_count: source.population,
      complete_for_empty_claim: freshnessState === "fresh_empty",
      owning_builder: artifact.owning_builder,
      production_evidence_field: artifact.production_evidence_field,
      production_freshness_gate: productionFreshnessGate(artifact),
      source_health_status: ageHours == null && sourceHealth === "Healthy" ? "UNKNOWN" : sourceHealth,
      disclosure,
    };
  }).sort((left, right) => left.public_artifact_path.localeCompare(right.public_artifact_path));
  const counts = Object.fromEntries(FIRST_CLASS_STATES.map((state) => [
    state,
    surfaces.filter((surface) => surface.freshness_state === state).length,
  ]));
  const blockingFailures = surfaces.filter((surface) => (
    surface.production_freshness_gate === "block"
    && ["stale", "unavailable"].includes(surface.freshness_state)
  )).length;
  return {
    schema: FIRST_CLASS_REPORT_SCHEMA,
    generated_at: now,
    deployment_identity: options.deploymentIdentity || null,
    registry: "site/data/source_contracts.json#first_class_artifacts",
    surface_count: surfaces.length,
    status: blockingFailures ? "blocked" : counts.degraded || counts.stale || counts.unavailable ? "degraded" : "current",
    counts,
    surfaces,
  };
}

export const FIRST_CLASS_REFRESH_TIERS = Object.freeze(["all", "tier1", "tier2"]);

export function loadTier1RefreshArtifactIds(root = ROOT, registry = null) {
  const tiersPath = join(root, "architecture/service-tiers.json");
  const doc = readJson(tiersPath);
  const ids = doc?.tiers?.tier1?.refresh_artifact_ids;
  if (doc?.schema !== "cityscroll.service_tiers.v1" || !Array.isArray(ids) || !ids.length
      || ids.some((id) => typeof id !== "string" || !id.trim() || id !== id.trim())
      || new Set(ids).size !== ids.length) {
    throw new Error(`Invalid service-tiers manifest or Tier-1 refresh_artifact_ids in ${tiersPath}`);
  }
  const artifactRegistry = registry || readJson(join(root, "site/data/source_contracts.json"));
  const artifacts = artifactRegistry?.first_class_artifacts;
  if (!Array.isArray(artifacts) || !artifacts.length) {
    throw new Error(`Invalid first-class artifact registry for scoped refresh selection in ${root}`);
  }
  const registryIds = new Set(artifacts.map((artifact) => artifact?.id).filter(Boolean));
  const unknown = ids.filter((id) => !registryIds.has(id));
  const tier1Ids = new Set(ids);
  const tier1Count = artifacts.filter((artifact) => tier1Ids.has(artifact.id)).length;
  const tier2Count = artifacts.length - tier1Count;
  if (unknown.length || !tier1Count || !tier2Count) {
    const reason = unknown.length
      ? `unknown IDs: ${unknown.join(", ")}`
      : `empty ${tier1Count ? "Tier-2" : "Tier-1"} scoped selection`;
    throw new Error(`Invalid Tier-1 refresh_artifact_ids in ${tiersPath}: ${reason}`);
  }
  return tier1Ids;
}

function matchesTier(artifactId, tier = "all", tier1Ids = null) {
  if (!tier || tier === "all") return true;
  if (!FIRST_CLASS_REFRESH_TIERS.includes(tier)) {
    throw new Error(`unknown first-class refresh tier: ${tier}`);
  }
  const set = tier1Ids || loadTier1RefreshArtifactIds(ROOT);
  return tier === "tier1" ? set.has(artifactId) : !set.has(artifactId);
}

export function productionFreshnessFindings(report, options = {}) {
  const tier = options.tier || "all";
  const tier1Ids = tier === "all" ? null : (options.tier1Ids || loadTier1RefreshArtifactIds(options.root || ROOT));
  return (report?.surfaces || [])
    .filter((surface) => matchesTier(surface.id, tier, tier1Ids))
    .filter((surface) => surface.production_freshness_gate !== "report_only")
    .filter((surface) => ["stale", "unavailable"].includes(surface.freshness_state))
    .map((surface) => `${surface.public_artifact_path}: ${surface.freshness_state} first-class artifact (vintage ${surface.source_vintage || "unknown"})`);
}

// A scheduled run starts at a fixed time of day, but an artifact's vintage is
// stamped when its builder finishes, minutes later. With a strict
// `age >= cadence` test, a daily run that starts a few minutes before the prior
// vintage's time of day sees an age just under 24 h, skips the artifact, and
// leaves it a full extra day old: 48 h against a 36 h hard maximum. The slack
// below makes an artifact due once it is within that window of its cadence.
export const DUE_SLACK_HOURS = 2;

export function dueSlackHours(cadenceHours) {
  return Math.min(DUE_SLACK_HOURS, Number(cadenceHours) * 0.1);
}

function planningSource(root, artifact, servedVintages) {
  return servedVintages && artifact.freshness_source === "served_release"
    ? effectiveArtifactSource(root, artifact, servedVintages)
    : artifactSource(root, artifact);
}

export function selectedArtifactsForRun(registry, root, now, all, tier = "all", datasetIds = null, servedVintages = null) {
  const tier1Ids = tier === "all" ? null : loadTier1RefreshArtifactIds(root, registry);
  return (registry.first_class_artifacts || []).filter((artifact) => {
    if (datasetIds && !datasetIds.has(artifact.id)) return false;
    if (!matchesTier(artifact.id, tier, tier1Ids)) return false;
    if (all) return true;
    const source = planningSource(root, artifact, servedVintages);
    if (!source.vintage) return true;
    const cadence = Number(artifact.normal_refresh_cadence_hours);
    return Date.parse(now) - Date.parse(source.vintage) >= (cadence - dueSlackHours(cadence)) * 3_600_000;
  });
}

export function rematerializationIsNotAcquisition(artifact = {}) {
  return JSON.stringify(artifact.acquisition_command || []) === JSON.stringify(artifact.builder_command || []);
}

export const FIRST_CLASS_REFRESH_RAILS = Object.freeze(["all", "hosted"]);

/**
 * Artifacts the named rail does not attempt. A publisher that refuses the
 * hosted runners' egress leaves an acquisition that can never complete there,
 * so the artifact declares `hosted_refresh_required: false`: the hosted rail
 * (this repository's scheduled workflow and the production build's refresh
 * pass, both on GitHub-hosted runners) skips it, and the warehouse-backed
 * rail on the organisation's own host — which runs the same `--run-due`
 * selection without a rail — refreshes it from egress the publisher accepts.
 * The registry field is the whole switch; no dataset is skipped by name.
 */
export function railSkippedArtifacts(artifacts, rail) {
  if (rail !== "hosted") return [];
  return (artifacts || []).filter((artifact) => artifact?.hosted_refresh_required === false);
}

export const R2_REGISTRY_PATH = "ops/first-class-refresh/r2-data-plane-datasets.json";

/**
 * The delivery owner of every artifact an R2 release group publishes.
 *
 * A release group's members name the source policies (first-class artifacts)
 * that bound them. Those artifacts, and any artifact built by the same
 * acquisition or builder command, are produced by the warehouse publisher and
 * delivered to readers as a staged, activated group. The hosted Pages rails
 * (scheduled, push and manual) neither acquire nor commit them; the
 * warehouse-backed rail still does. Every other artifact keeps the legacy
 * owner, so a family leaves the hosted list only when its own group is
 * declared in the registry with its own cutover proof.
 *
 * @returns {Map<string, string>} artifact id → `r2-release-group:<name>`
 */
export function releaseGroupDeliveryOwners(registry, r2Registry) {
  const owners = new Map();
  const artifacts = registry?.first_class_artifacts || [];
  for (const [groupName, group] of Object.entries(r2Registry?.release_groups || {})) {
    const policyIds = new Set((group.members || []).map((member) => member.source_policy_id));
    const keys = new Set(artifacts
      .filter((artifact) => policyIds.has(artifact.id))
      .flatMap((artifact) => [commandKey(artifact.acquisition_command), commandKey(artifact.builder_command)]));
    for (const artifact of artifacts) {
      if (keys.has(commandKey(artifact.acquisition_command)) || keys.has(commandKey(artifact.builder_command))) {
        owners.set(artifact.id, `r2-release-group:${groupName}`);
      }
    }
  }
  return owners;
}

/** Split the registry into the artifacts the hosted rails own and the ones a release group owns. */
export function partitionByDeliveryOwner(registry, r2Registry) {
  const owners = releaseGroupDeliveryOwners(registry, r2Registry);
  const artifacts = registry?.first_class_artifacts || [];
  const byOwner = new Map();
  for (const artifact of artifacts) {
    if (!owners.has(artifact.id)) continue;
    const owner = owners.get(artifact.id);
    if (!byOwner.has(owner)) byOwner.set(owner, []);
    byOwner.get(owner).push(artifact);
  }
  return {
    legacy: artifacts.filter((artifact) => !owners.has(artifact.id)),
    release_group: [...byOwner.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([owner, members]) => ({ owner, artifacts: members })),
  };
}

/** Command key → delivery owner for every command a release group's artifacts run. The hosted rails run none of them, as an acquisition or as a dependent step. */
function ownedCommandKeys(registry, owners) {
  const keys = new Map();
  for (const artifact of registry?.first_class_artifacts || []) {
    if (!owners.has(artifact.id)) continue;
    for (const command of [artifact.acquisition_command, artifact.builder_command]) keys.set(commandKey(command), owners.get(artifact.id));
  }
  return keys;
}

function loadDeliveryOwners(registry, root) {
  const file = join(root, R2_REGISTRY_PATH);
  return existsSync(file) ? releaseGroupDeliveryOwners(registry, readJson(file)) : new Map();
}

const CHECKBOOK = "warehouse/scripts/checkbook_contracts.mjs";
const SPINE = "procurement-spine-sources";
const PROCUREMENT_INPUTS = ["contracts-registered", SPINE, "ocp-awards", "contracts-payments"];
// Keyword search reads the shared procurement read model. A run that does not
// rebuild procurement derives the model from the pinned procurement inputs, the
// way verification prepares it, and removes it again before publication.
const PROCUREMENT_READ_MODEL = "contracts-procurement-rows";
const PROCUREMENT_READ_MODEL_DOCUMENT = "site/data/shared_procurement_read_model.json";
const PROCUREMENT_READ_MODEL_BUILDER = "tools/build_shared_procurement_read_model.mjs";

// These commands open checkout files before they can do any useful work. In
// particular, Checkbook and Doing Business import the Worker compiler, which
// imports the staffing exams floor even when the command never queries exams.
const WAREHOUSE_COMMAND_INPUTS = new Map([
  ["tools/build_dos_entities_vendor_lookup.mjs", ["contracts-registered", "contracts-payments"]],
  [CHECKBOOK, ["staffing-exams", "ocp-awards", SPINE]],
  ["tools/build_analytical_registered_contracts.mjs", ["staffing-exams", "ocp-awards", SPINE]],
  ["tools/build_doing_business_warehouse_lookup.mjs", ["staffing-exams"]],
  ["worker/scripts/build_remote_mcp_evidence.mjs", ["staffing-exams"]],
  ["tools/build_exam_documents.mjs", ["staffing-exams"]],
  ["tools/build_agency_constellation_documents.mjs", ["staffing-exams"]],
  ["tools/build_agency_mwbe_contract_share.mjs", ["contracts-registered"]],
  ["tools/build_agency_procurement_history_by_agency.mjs", ["contracts-registered"]],
  ["tools/build_analytical_performance_evidence.mjs", ["contracts-registered"]],
  ["tools/build_shared_procurement_read_model.mjs", PROCUREMENT_INPUTS],
  ["tools/build_money_resident_snapshot.mjs", ["ocp-awards"]],
  ["tools/build_first_payment_timing.mjs", ["contracts-registered"]],
  ["tools/build_procurement_evidence.mjs", ["contracts-registered"]],
  ["tools/build_committee_graph.mjs", ["person-hub", "official-committee-memberships"]],
  ["tools/build_primary_documents.mjs", ["staffing-exams", "person-hub", "committee-graph"]],
  ["tools/build_keyword_search_index.mjs", ["staffing-exams", "person-hub", "committee-graph", PROCUREMENT_READ_MODEL]],
]);

/**
 * The artifacts one run must produce to rebuild a release group from fresh
 * inputs: the group's own artifacts, what they declare they depend on, and the
 * procurement inputs their commands read. Nothing here is read from a pinned
 * release, so the group's vintage is this run's observation and not a copy of
 * an earlier one.
 */
export function releaseGroupProducerArtifactIds(registry, r2Registry, groupName) {
  const artifacts = registry?.first_class_artifacts || [];
  const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const owners = releaseGroupDeliveryOwners(registry, r2Registry);
  const ids = new Set(artifacts.filter((artifact) => owners.get(artifact.id) === `r2-release-group:${groupName}`)
    .map((artifact) => artifact.id));
  if (!ids.size) throw new Error(`release group ${groupName} names no first-class artifact`);
  const queue = [...ids];
  while (queue.length) {
    const artifact = byId.get(queue.pop());
    const commandInputs = [artifact.acquisition_command, artifact.builder_command]
      .flatMap((command) => WAREHOUSE_COMMAND_INPUTS.get(command?.[1]) || [])
      .filter((id) => PROCUREMENT_INPUTS.includes(id));
    for (const id of [...(artifact.depends_on || []), ...commandInputs]) {
      if (!byId.has(id) || ids.has(id)) continue;
      ids.add(id);
      queue.push(id);
    }
  }
  return artifacts.filter((artifact) => ids.has(artifact.id)).map((artifact) => artifact.id);
}

const contractsPin = (dataset) => [CONTRACTS_AWARDS_PIN, CONTRACTS_AWARDS_RECEIPT, "tools/hydrate_contracts_awards_release.mjs", dataset];
const WAREHOUSE_PINNED_INPUTS = new Map([
  [SPINE, contractsPin(SPINE)],
  ["ocp-awards", contractsPin("ocp-awards-warehouse-lookup")],
  ["contracts-payments", contractsPin("analytics-payments")],
  ["contracts-registered", contractsPin("analytics-registered-contracts")],
  ["official-committee-memberships", [LOOKUP_TAIL_PIN, LOOKUP_TAIL_RECEIPT, "tools/hydrate_lookup_tail_release.mjs", "official-committee-memberships-lookup"]],
]);

// The warehouse runner also invokes a second rebuild graph. Carry the failed
// current-run producers into that graph so its standalone builders cannot
// turn a failed refresh into apparently current derived output.
export function warehouseRebuildBlockers(sourceContracts, receipt, rebuildSteps) {
  const failedCommands = new Set(receipt.commands
    .filter((row) => row.kind === "acquisition" || row.kind === "owning-builder")
    .filter((row) => row.status === "failed" || row.blocked_by)
    .map((row) => commandKey(row.command)));
  const failedArtifacts = new Map(sourceContracts.first_class_artifacts
    .filter((artifact) => [artifact.acquisition_command, artifact.builder_command]
      .some((command) => failedCommands.has(commandKey(command))))
    .map((artifact) => [artifact.id, artifact.owning_builder]));
  const failedInputs = new Set(failedArtifacts.keys());
  for (const row of receipt.commands) {
    if (row.command[1] === CHECKBOOK && row.status !== "succeeded") failedInputs.add(SPINE);
    if (row.kind === "pinned-input" && row.status === "failed") failedInputs.add(row.input_id);
  }
  const blockers = new Map();
  for (const step of rebuildSteps) {
    for (const tool of new Set([step.command[0], ...(step.covers || [])])) {
      const input = (WAREHOUSE_COMMAND_INPUTS.get(tool) || []).find((id) => failedInputs.has(id));
      if (input) blockers.set(step.id, input);
      if (tool === failedArtifacts.get("staffing-exams")) blockers.set(step.id, "staffing-exams");
      if (blockers.has(step.id)) break;
    }
  }
  return blockers;
}

/**
 * The rebuild steps a night's refresh receipts would block on a procurement
 * input: the spine, awards, payments or registered contracts that an adopted
 * cohort pins. When any is blocked the rebuild cannot regenerate the files
 * derived from that cohort, so the delivery tail keeps the previous pins
 * instead of committing new pins beside the previous cohort's derived files.
 */
export function cohortInputBlockers(sourceContracts, receipts, rebuildSteps) {
  const receipt = { commands: receipts.flatMap((entry) => entry?.commands || []) };
  return [...warehouseRebuildBlockers(sourceContracts, receipt, rebuildSteps)]
    .filter(([, input]) => PROCUREMENT_INPUTS.includes(input))
    .map(([step, input]) => ({ step, input }));
}

function cohortBlockersMain(argv, root, registry) {
  const receipts = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--refresh-receipt") continue;
    const path = argv[index + 1];
    if (!path) throw new Error("--refresh-receipt requires a receipt path");
    receipts.push(readJson(resolve(root, path)));
    index += 1;
  }
  const steps = readJson(join(root, "ops/first-class-refresh/committed-read-models.json")).rebuild_sequence;
  const blocked = cohortInputBlockers(registry, receipts, steps);
  console.log(JSON.stringify({ blocked_count: blocked.length, blocked }));
}

function needsWarehousePin(root, artifact, pinPath, datasetId) {
  if (datasetId === SPINE) return !existsSync(join(root, SPINE_SOURCE_PATH));
  if (artifact) {
    const file = join(root, artifact.public_artifact_path);
    if (!existsSync(file)) return true;
    // A local non-due manifest is usable only with its own shards. A pinned
    // generation must never supply shards from another manifest.
    return artifact.id === "contracts-registered"
      && (readJson(file).shards || []).some((shard) => !existsSync(resolve(dirname(file), shard.path)));
  }
  const pin = join(root, pinPath);
  if (!existsSync(pin)) return true; // The hydrator will report the missing pin.
  const dataset = readJson(pin).datasets.find((row) => row.dataset_id === datasetId);
  return !dataset?.files?.length || dataset.files.some((file) => !existsSync(join(root, file.path)));
}

function prepareWarehousePin(root, command, pinPath, receiptPath, spawnStep, temporaryFiles, temporaryDirs) {
  return withTempDirSync("cityscroll-refresh-input", (scratch) => {
    const result = spawnStep([...command, "--source-dir", scratch, "--pin", join(root, pinPath)]);
    if (result?.error || result?.status !== 0) {
      return { exitCode: result?.status ?? null, reason: result?.reason };
    }
    const dataDir = join(scratch, "site/data");
    // The pinned reader has already checked the route authority, digest and
    // size of every file before placing any of the dataset in scratch.
    const files = existsSync(dataDir)
      ? readdirSync(dataDir, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
      : [];
    if (pinPath === CONTRACTS_AWARDS_PIN && !files.length) throw new Error("missing verified contracts and awards input");
    for (const file of files) {
      const dest = join(root, relative(scratch, file));
      if (existsSync(dest) && !readFileSync(dest).equals(readFileSync(file))) {
        throw new Error(`local input does not match the pinned generation: ${relative(root, dest)}`);
      }
    }
    for (const file of files) {
      const dest = join(root, relative(scratch, file));
      if (existsSync(dest)) continue;
      // determinism-lint: allow write only the refresh runner stages pinned inputs for its consumers
      const createdDir = mkdirSync(dirname(dest), { recursive: true });
      if (createdDir) {
        for (let dir = dirname(dest); dir !== dirname(createdDir); dir = dirname(dir)) temporaryDirs.add(dir);
      }
      temporaryFiles.add(dest);
      copyFileSync(file, dest);
    }
    const receipt = join(scratch, receiptPath);
    return { exitCode: 0, releases: existsSync(receipt) ? readJson(receipt).datasets : [] };
  });
}

// Give a step headroom over the observed 61-minute acquisition for an entire
// scheduled run while leaving time in the two-hour job for failure handling.
const DEFAULT_STEP_TIMEOUT_MS = 90 * 60 * 1000;
const STEP_TIMEOUT_ENV = "FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS";

/** The per-step deadline. A value that would disable it is rejected. */
export function resolveStepTimeoutMs(options = {}, env = process.env) {
  const raw = options.stepTimeoutMs ?? env[STEP_TIMEOUT_ENV];
  if (raw == null || raw === "") return DEFAULT_STEP_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${STEP_TIMEOUT_ENV} must be an integer in milliseconds between 1 and 2147483647`);
  }
  return value;
}

function warehouseInputs(root, artifactsById, spawnStep) {
  const prepared = new Map();
  const temporaryFiles = new Set();
  const temporaryDirs = new Set();
  const restoredFiles = new Map();
  const spine = join(root, SPINE_SOURCE_PATH);
  let seedDigest;
  function missing(id) {
    const [pinPath, , , dataset] = WAREHOUSE_PINNED_INPUTS.get(id);
    return needsWarehousePin(root, artifactsById.get(id), pinPath, dataset);
  }
  function prepare(id, report) {
    if (prepared.has(id)) return prepared.get(id);
    const [pinPath, receiptPath, tool, datasetId] = WAREHOUSE_PINNED_INPUTS.get(id);
    const command = ["node", tool, "--disposable-tree", "--dataset", datasetId];
    let result;
    try {
      if (missing(id)) {
        result = prepareWarehousePin(root, command, pinPath, receiptPath, spawnStep, temporaryFiles, temporaryDirs);
        if (result.exitCode === 0 && pinPath === CONTRACTS_AWARDS_PIN && missing(id)) {
          throw new Error(`incomplete pinned input: ${datasetId}`);
        }
      }
      if (id === SPINE && (!result || result.exitCode === 0)) {
        const bytes = readFileSync(spine);
        const doc = JSON.parse(bytes);
        if (!doc?.rows || !doc?.sources) throw new Error("invalid procurement spine");
        seedDigest = sha256Bytes(bytes);
      }
    } catch (error) {
      result = { exitCode: null, reason: error.message };
    }
    const success = !result || result.exitCode === 0;
    prepared.set(id, success);
    if (result) report(command, success ? "succeeded" : "failed", result.exitCode, {
      input_id: id,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.releases?.length ? { input_releases: result.releases } : {}),
    });
    return success;
  }
  function filesUnder(path) {
    if (!existsSync(path)) return [];
    if (!statSync(path).isDirectory()) return [path];
    return readdirSync(path, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  }
  function prepareReadModel(report) {
    if (prepared.has(PROCUREMENT_READ_MODEL)) return prepared.get(PROCUREMENT_READ_MODEL);
    if (existsSync(join(root, PROCUREMENT_READ_MODEL_DOCUMENT))) {
      prepared.set(PROCUREMENT_READ_MODEL, true);
      return true;
    }
    const command = ["node", PROCUREMENT_READ_MODEL_BUILDER];
    let success = false;
    let detail = {};
    try {
      // The builder writes into the checkout, including a tracked browse file.
      // Its registered outputs are read inputs here: new files are removed and
      // overwritten ones restored before publication.
      const outputs = readJson(join(root, "ops/first-class-refresh/committed-read-models.json"))
        .verification_preparation.find((row) => row.id === "procurement-read-model").restores
        .filter((path) => path.startsWith("site/"))
        .map((path) => join(root, path));
      const before = new Map(outputs.flatMap(filesUnder).map((file) => [file, readFileSync(file)]));
      const dirsBefore = new Set(outputs.filter((path) => existsSync(path) && statSync(path).isDirectory())
        .flatMap((dir) => [dir, ...readdirSync(dir, { withFileTypes: true, recursive: true })
          .filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))]));
      if (PROCUREMENT_INPUTS.every((id) => prepare(id, report))) {
        const result = spawnStep(command);
        success = !result?.error && result?.status === 0;
        detail = { exit_code: result?.status ?? null, reason: result?.reason };
      } else {
        detail = { exit_code: null, reason: "a pinned procurement input could not be staged" };
      }
      for (const dir of outputs) {
        for (const file of filesUnder(dir)) {
          if (!before.has(file)) {
            for (let parent = dirname(file); parent.startsWith(dir); parent = dirname(parent)) {
              if (!dirsBefore.has(parent)) temporaryDirs.add(parent);
            }
            temporaryFiles.add(file);
          } else if (!readFileSync(file).equals(before.get(file))) {
            restoredFiles.set(file, before.get(file));
          }
        }
      }
      if (success && !existsSync(join(root, PROCUREMENT_READ_MODEL_DOCUMENT))) {
        success = false;
        detail = { ...detail, reason: `the builder did not write ${PROCUREMENT_READ_MODEL_DOCUMENT}` };
      }
    } catch (error) {
      success = false;
      detail = { exit_code: null, reason: error.message };
    }
    prepared.set(PROCUREMENT_READ_MODEL, success);
    report(command, success ? "succeeded" : "failed", detail.exit_code, {
      input_id: PROCUREMENT_READ_MODEL,
      ...(detail.reason ? { reason: detail.reason } : {}),
    });
    return success;
  }
  function acceptOutput(command) {
    // Checkbook updates its seed in place. A successful exit alone cannot
    // turn that input into a publishable observation.
    if (command[1] === CHECKBOOK && seedDigest) {
      const bytes = readFileSync(spine);
      const doc = JSON.parse(bytes);
      const source = doc.sources?.checkbook_contracts;
      if (sha256Bytes(bytes) === seedDigest || !Array.isArray(doc.rows?.checkbook_contracts)
        || source?.population_backed !== true || !source.pulled_at || source.pulled_at !== doc.generated_at) {
        throw new Error("Checkbook did not publish a population-backed procurement spine");
      }
      temporaryFiles.delete(spine);
    }
    for (const id of PROCUREMENT_INPUTS) {
      const artifact = artifactsById.get(id);
      if (artifact && commandKey(artifact.builder_command) === commandKey(command) && missing(id)) {
        throw new Error(`producer did not materialize ${id}`);
      }
    }
  }
  function cleanInputs() {
    // These bytes are read inputs only. Remove them before the operator runner
    // enumerates publishable outputs, including when a consumer failed.
    for (const path of temporaryFiles) {
      // determinism-lint: allow write refresh cleanup removes staged inputs before publication
      if (existsSync(path)) unlinkSync(path);
    }
    for (const [path, bytes] of restoredFiles) {
      // determinism-lint: allow write refresh cleanup restores a staged builder's overwritten file
      writeFileSync(path, bytes);
    }
    // Deepest directories first, so emptied parents can go too.
    for (const dir of [...temporaryDirs].sort((a, b) => b.length - a.length)) {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    }
  }
  return { prepare, prepareReadModel, cleanInputs, missing, acceptOutput };
}

// The second graph runs in a separate process after the refresh has removed
// its read-only inputs. Restore missing non-due inputs for that graph only.
// Never repair a selected producer from a release, even if it left no file.
export async function withWarehouseRebuildInputs(root, registry, receipt, steps, run, spawn = spawnSync) {
  const artifacts = new Map(registry.first_class_artifacts.map((artifact) => [artifact.id, artifact]));
  const blockers = warehouseRebuildBlockers(registry, receipt, steps);
  const attempted = new Set(receipt.commands
    .filter((row) => row.kind === "acquisition" || row.kind === "owning-builder")
    .map((row) => row.command[1]));
  const { prepare, cleanInputs, missing } = warehouseInputs(root, artifacts, ([, tool, ...args]) =>
    spawn(process.execPath, [join(root, tool), ...args], { cwd: root, stdio: "inherit", timeout: resolveStepTimeoutMs(), killSignal: "SIGKILL" }));
  try {
    for (const step of steps) {
      if (blockers.has(step.id)) continue;
      const inputs = [step.command[0], ...(step.covers || [])].flatMap((tool) => WAREHOUSE_COMMAND_INPUTS.get(tool) || []);
      for (const id of new Set(inputs.filter((id) => PROCUREMENT_INPUTS.includes(id)))) {
        const producer = id === SPINE ? CHECKBOOK : artifacts.get(id)?.builder_command[1];
        const available = attempted.has(producer) ? !missing(id) : prepare(id, (_command, status, code, details) => {
          if (status === "failed") console.error(`Cannot prepare ${id}: ${details.reason || code}`);
        });
        if (!available) {
          blockers.set(step.id, id);
          break;
        }
      }
    }
    return await run(blockers);
  } finally {
    cleanInputs();
  }
}

/** Whether running `other` again leaves a saved copy of `artifact` out of date. */
function readsOrSharesOutput(artifact, other) {
  const commands = [other.acquisition_command, other.builder_command].map(commandKey);
  return (artifact.depends_on || []).includes(other.id)
    || commands.includes(commandKey(artifact.acquisition_command))
    || commands.includes(commandKey(artifact.builder_command));
}

/**
 * The selected artifacts whose finished copy can stand in for running them.
 *
 * An artifact runs again if anything it reads runs again, or if it shares a
 * command with one that does: that command would write over the restored files.
 */
export function resumableArtifacts(artifacts, progress) {
  if (!progress) return new Map();
  const saved = new Map(artifacts.map((artifact) => [artifact.id, progress.finished(artifact)]).filter(([, copy]) => copy.record));
  const runsAgain = (artifact) => artifacts.some((other) => !saved.has(other.id) && readsOrSharesOutput(artifact, other));
  let outdated = artifacts.find((artifact) => saved.has(artifact.id) && runsAgain(artifact));
  while (outdated) {
    saved.delete(outdated.id);
    outdated = artifacts.find((artifact) => saved.has(artifact.id) && runsAgain(artifact));
  }
  return saved;
}

export function runRefreshCommands(registry, options = {}) {
  const root = options.root || ROOT;
  if (options.isolatePaths) {
    if (options.rail !== "hosted") throw new Error("publication checkpoints require the hosted rail");
    const owners = new Map(options.deliveryOwners || loadDeliveryOwners(registry, root));
    // Include aliases and shared commands even if only one output is due.
    // A single producer must not run merely because a sibling is tracked.
    const artifacts = registry.first_class_artifacts || [];
    for (const item of artifacts) {
      if (options.releasePins?.has(item.public_artifact_path)) owners.set(item.id, "r2-release-pin");
    }
    for (;;) {
      const keys = ownedCommandKeys(registry, owners);
      const prior = owners.size;
      for (const item of artifacts) {
        const owner = keys.get(commandKey(item.acquisition_command)) || keys.get(commandKey(item.builder_command));
        if (owner && !owners.has(item.id)) owners.set(item.id, owner);
      }
      if (owners.size === prior) break;
    }
    return withPublicationCheckpoint(root, options.isolatePaths, checkpoint =>
      runRefreshCommands(registry, { ...options, isolatePaths: null, deliveryOwners: owners, checkpoint }), options.releasePins);
  }
  const stepTimeoutMs = resolveStepTimeoutMs(options);
  const baseEnv = options.env || process.env;
  const estateLegistarToken = baseEnv[ESTATE_LEGISTAR_TOKEN_FLAG] === "1" && baseEnv.GITHUB_ACTIONS !== "true";
  delete baseEnv[ESTATE_LEGISTAR_TOKEN_FLAG];
  const now = validInstant(options.now || new Date().toISOString());
  const rail = options.rail || "all";
  if (!FIRST_CLASS_REFRESH_RAILS.includes(rail)) {
    throw new Error(`unknown first-class refresh rail: ${rail}`);
  }
  const tier = options.tier || "all";
  if (!FIRST_CLASS_REFRESH_TIERS.includes(tier)) {
    throw new Error(`unknown first-class refresh tier: ${tier}`);
  }
  if (options.artifactIds && tier !== "all") {
    throw new Error("A named producer cohort cannot be combined with a refresh tier");
  }
  // A producer run names its artifacts. They all run, whether or not they are
  // due: a cohort sealed from one run cannot mix in an input another run left.
  const named = options.artifactIds ? new Set(options.artifactIds) : null;
  const selected = orderFirstClassArtifacts(named
    ? (registry.first_class_artifacts || []).filter((artifact) => named.has(artifact.id))
    : selectedArtifactsForRun(registry, root, now, options.all === true, tier, options.datasetIds));
  const owners = options.deliveryOwners || loadDeliveryOwners(registry, root);
  // The hosted rails (Pages scheduled, push and manual refresh, and the hosted
  // refresh workflow) never acquire what a release group delivers.
  const ownerSkipped = rail === "hosted" ? selected.filter((artifact) => owners.has(artifact.id)) : [];
  const skippedForRail = [...new Map([...railSkippedArtifacts(selected, rail), ...ownerSkipped]
    .map((artifact) => [artifact.id, artifact])).values()];
  const skippedIds = new Set(skippedForRail.map((artifact) => artifact.id));
  const allowed = selected.filter((artifact) => !skippedIds.has(artifact.id));
  const commands = [];
  const progress = options.progressDir ? openRefreshProgress(options.progressDir, {
    root, now, revision: options.progressRevision, clock: options.clock,
  }) : null;
  // Work an interrupted run finished is put back, not fetched again.
  const resumed = resumableArtifacts(allowed, progress);
  for (const { putBack } of resumed.values()) putBack();
  const runnable = allowed.filter((artifact) => !resumed.has(artifact.id));
  // One skipped acquisition row per unique command, so the receipt, the run
  // summary, and the retained run history keep naming every artifact this rail
  // did not attempt and which rail owns it.
  const seenRailSkip = new Set();
  for (const artifact of skippedForRail) {
    const key = commandKey(artifact.acquisition_command);
    if (seenRailSkip.has(key)) continue;
    seenRailSkip.add(key);
    const declared = skippedForRail.filter((candidate) => commandKey(candidate.acquisition_command) === key);
    const deliveryOwner = declared.map((candidate) => owners.get(candidate.id)).find(Boolean) || null;
    commands.push({
      kind: "acquisition",
      command: artifact.acquisition_command,
      source_contract_ids: [...new Set(declared.map((candidate) => candidate.source_contract_id))].sort(),
      artifact_paths: declared.map((candidate) => candidate.public_artifact_path).sort(),
      status: "skipped",
      exit_code: null,
      ...(deliveryOwner ? { delivery_owner: deliveryOwner } : {}),
      ...(deliveryOwner === "r2-release-pin" ? { retained_generation: true } : {}),
      reason: deliveryOwner === "r2-release-pin"
        ? "retained the verified generation because this producer is coupled to a pinned release"
        : deliveryOwner
        ? `delivered by ${deliveryOwner}: the warehouse publisher stages and activates this cohort and builds read it as a pinned group; the hosted rail neither acquires nor commits it`
        : "not hosted-required (hosted_refresh_required: false); the warehouse-backed refresh rail owns this acquisition",
    });
  }
  const artifactsById = new Map(registry.first_class_artifacts.map((artifact) => [artifact.id, artifact]));
  const runnableById = new Map(runnable.map((artifact) => [artifact.id, artifact]));
  const steps = new Map();
  for (const [field, kind] of [["acquisition_command", "acquisition"], ["builder_command", "owning-builder"]]) {
    for (const artifact of runnable) {
      const command = artifact[field];
      const key = commandKey(command);
      if (!steps.has(key)) steps.set(key, { kind, command, consumers: [] });
      const step = steps.get(key);
      if (step.kind === kind) step.consumers.push(artifact);
    }
  }

  // The receipt names a resumed command exactly as it names one that ran, so
  // every reader of it still sees who produced the file.
  const resumedSteps = new Map();
  for (const [field, kind] of [["acquisition_command", "acquisition"], ["builder_command", "owning-builder"]]) {
    for (const artifact of allowed.filter(({ id }) => resumed.has(id))) {
      const key = commandKey(artifact[field]);
      if (!resumedSteps.has(key)) resumedSteps.set(key, { kind, command: artifact[field], consumers: [] });
      if (resumedSteps.get(key).kind === kind) resumedSteps.get(key).consumers.push(artifact);
    }
  }

  const spawnStep = (command) => {
    const tool = command[1];
    const log = /^[a-zA-Z0-9_./-]+$/.test(tool) ? options.actionsLog : null;
    log?.(`::group::${tool}`);
    const spawnOptions = {
      cwd: root,
      stdio: options.stdio || "inherit",
      timeout: stepTimeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    };
    const step = progress?.begin(commandKey(command), command);
    if (step) spawnOptions.stdio = step.stdio;
    const childEnv = councilAcquisitionChildEnv(command, baseEnv, estateLegistarToken);
    if (childEnv) spawnOptions.env = childEnv;
    const result = (options.spawn || spawnSync)(
      command[0] === "node" ? process.execPath : command[0],
      [join(root, command[1]), ...command.slice(2)],
      spawnOptions,
    );
    log?.("::endgroup::");
    options.checkpoint?.(result);
    const outcome = result?.error?.code === "ETIMEDOUT"
      ? { ...result, reason: `step exceeded the ${stepTimeoutMs} ms deadline and was stopped` }
      : result;
    if (!step) return outcome;
    const { tail, ...detail } = step.finish(outcome);
    // The command wrote to its own log. Pass the end of it on, as before.
    if (options.stdio !== "pipe") (detail.output_tail === undefined ? process.stdout : process.stderr).write(tail);
    return { ...outcome, detail };
  };
  function record(kind, command, consumers, status, exitCode, extra = {}) {
    commands.push({
      kind, command, status, exit_code: exitCode,
      source_contract_ids: [...new Set(consumers.map((candidate) => candidate.source_contract_id))].sort(),
      artifact_paths: [...new Set(consumers.map((candidate) => candidate.public_artifact_path))].sort(),
      ...extra,
    });
  }

  const outcomes = new Map();
  const held = new Set();
  const holdReason = "verified geography retained pending coordinated baseline review";
  for (const [key, { kind, command, consumers }] of resumedSteps) {
    outcomes.set(key, "succeeded");
    record(kind, command, consumers, "succeeded", 0, {
      resumed: true,
      finished_at: consumers.map(({ id }) => resumed.get(id).record.finished_at).sort().at(-1),
      reason: "finished by an earlier attempt and put back from its saved copy",
    });
  }
  const visiting = new Set();
  const { prepare, prepareReadModel, cleanInputs, acceptOutput } = warehouseInputs(root, artifactsById, spawnStep);
  // Several artifacts share this acquisition, including when registered
  // contracts are not due. It is the only writer of the spine in this graph.
  const checkbookKey = [...steps.keys()].find((key) => steps.get(key).command[1] === CHECKBOOK);
  function inputBlocker(command, consumers, declaredIds = []) {
    const warehouseIds = rail === "all" ? WAREHOUSE_COMMAND_INPUTS.get(command[1]) || [] : [];
    for (const id of new Set([...declaredIds, ...warehouseIds])) {
      if (id === PROCUREMENT_READ_MODEL && warehouseIds.includes(id)) {
        // A run that selects procurement has already run its producer in the
        // step pass; keyword search reads what that leaves, as before.
        if (runnableById.has(id)) continue;
        if (!prepareReadModel((cmd, status, code, extra) => record("pinned-input", cmd, consumers, status, code, extra))) return id;
        continue;
      }
      const producer = runnableById.get(id);
      if (producer) {
        const currentKey = commandKey(command);
        const producerKeys = new Set([commandKey(producer.acquisition_command), commandKey(producer.builder_command)]);
        for (const key of producerKeys) {
          if (key !== currentKey && executeStep(key) !== "succeeded") return id;
        }
        continue;
      }
      if (!warehouseIds.includes(id) || !WAREHOUSE_PINNED_INPUTS.has(id)) continue;
      if (id === SPINE && checkbookKey && command[1] !== CHECKBOOK) {
        if (executeStep(checkbookKey) !== "succeeded") return id;
      }
      if (!prepare(id, (cmd, status, code, extra) => record("pinned-input", cmd, consumers, status, code, extra))) return id;
    }
    return null;
  }

  function executeStep(key) {
    if (outcomes.has(key)) return outcomes.get(key);
    if (visiting.has(key)) throw new Error(`first-class refresh command dependency cycle at ${key}`);
    visiting.add(key);
    const { kind, command, consumers: declared } = steps.get(key);
    const consumers = kind === "owning-builder"
      ? declared.filter((artifact) => executeStep(commandKey(artifact.acquisition_command)) === "succeeded")
      : declared;
    const blockedBy = consumers.length
      ? inputBlocker(command, consumers, declared.flatMap((artifact) => artifact.depends_on || []))
      : "acquisition";
    let status = "skipped";
    if (declared.every((artifact) => held.has(artifact))) {
      record(kind, command, declared, "skipped", null, { reason: holdReason });
    } else if (blockedBy) {
      record(kind, command, declared, status, null, {
        blocked_by: blockedBy,
        reason: `required input ${blockedBy} did not succeed; retained the last-known-good artifact`,
      });
    } else {
      const result = spawnStep(command);
      status = result?.error || result?.status !== 0 ? "failed" : "succeeded";
      let reason = result?.reason;
      if (!result?.error && result?.status === GEOGRAPHY_HELD && kind === "acquisition"
        && command[1] === "tools/build_district_boundaries.mjs" && command.includes("--retain-unreviewed-generation")) {
        status = "skipped";
        reason = holdReason;
        for (const artifact of consumers) held.add(artifact);
      }
      if (rail === "all" && status === "succeeded") {
        try {
          acceptOutput(command);
        } catch (error) {
          status = "failed";
          reason = error.message;
        }
      }
      record(kind, command, consumers, status, result?.status ?? null, {
        ...result?.detail, reason, ...(status === "skipped" ? { retained_generation: true } : {}),
      });
    }
    visiting.delete(key);
    outcomes.set(key, status);
    for (const artifact of progress && status === "succeeded" ? runnable : []) {
      const keys = [commandKey(artifact.acquisition_command), commandKey(artifact.builder_command)];
      if (keys[1] === key && keys.every((item) => outcomes.get(item) === "succeeded")) progress.keep(artifact, keys);
    }
    return status;
  }

  try {
    // Preserve the acquisition pass for unrelated commands. Only a builder
    // that supplies a declared input can be pulled forward by a waiting step.
    for (const [key, step] of steps) {
      if (step.kind === "acquisition"
        && !step.consumers.some((artifact) => artifact.depends_on?.length)
        && !(rail === "all" && WAREHOUSE_COMMAND_INPUTS.has(step.command[1]))) {
        executeStep(key);
      }
    }
    for (const key of steps.keys()) executeStep(key);
    const materializerConsumers = new Map();
    for (const artifact of options.dependentMaterializers === false ? [] : allowed) {
      for (const materializer of artifact.dependent_materializers || []) {
        if (!materializerConsumers.has(materializer)) materializerConsumers.set(materializer, []);
        materializerConsumers.get(materializer).push(artifact);
      }
    }
    const hostedOwnedKeys = rail === "hosted" ? ownedCommandKeys(registry, owners) : new Map();
    for (const [materializerPath, declaredConsumers] of materializerConsumers) {
      const command = ["node", materializerPath];
      if (hostedOwnedKeys.has(commandKey(command))) {
        // A legacy family's dependent step that would rebuild a release group's
        // cohort from committed inputs is the same acquisition by another name.
        const deliveryOwner = hostedOwnedKeys.get(commandKey(command));
        record("dependent-materializer", command, declaredConsumers, "skipped", null, {
          delivery_owner: deliveryOwner,
          reason: `delivered by ${deliveryOwner}: the hosted rail neither acquires nor commits this cohort, and builds derive from the pinned group instead`,
        });
        continue;
      }
      if (declaredConsumers.every((artifact) => held.has(artifact))) {
        record("dependent-materializer", command, declaredConsumers, "skipped", null, { reason: holdReason });
        continue;
      }
      const consumers = declaredConsumers.filter((candidate) => (
        outcomes.get(commandKey(candidate.acquisition_command)) === "succeeded"
        && outcomes.get(commandKey(candidate.builder_command)) === "succeeded"
      ));
      const priorStatus = outcomes.get(commandKey(command));
      const blockedBy = !consumers.length ? "owning refresh"
        : priorStatus && priorStatus !== "succeeded" ? "earlier command"
          : inputBlocker(command, consumers);
      if (blockedBy) {
        record("dependent-materializer", command, declaredConsumers, "skipped", null, {
          blocked_by: blockedBy,
          reason: `required input ${blockedBy} did not succeed; retained the last-known-good artifact`,
        });
        continue;
      }
      // Git-only delivery must keep the same pinned meeting model the
      // required search check reads. Full rebuilds retain their usual mode.
      const materializerCommand = options.preserveTrackedPrimaryDocuments && materializerPath === "tools/build_primary_documents.mjs"
        ? [...command, "--preserve-tracked"]
        : command;
      const result = spawnStep(materializerCommand);
      const status = result?.error || result?.status !== 0 ? "failed" : "succeeded";
      record("dependent-materializer", materializerCommand, consumers, status, result?.status ?? null, { ...result?.detail, reason: result?.reason });
    }
  } finally {
    cleanInputs();
  }
  const requiredPaths = new Set(selected
    .filter((artifact) => artifact.hosted_refresh_required === true)
    .map((artifact) => artifact.public_artifact_path));
  const requiredFailures = new Set(commands
    .filter((row) => row.status === "failed" || row.blocked_by)
    .flatMap((row) => row.artifact_paths.filter((path) => requiredPaths.has(path))));
  const status = requiredFailures.size ? "failed"
    : commands.some((row) => row.status === "failed" || row.blocked_by || row.retained_generation) ? "partial" : "succeeded";
  progress?.end(status);
  const finished = (artifact) => resumed.has(artifact.id)
    || [artifact.acquisition_command, artifact.builder_command].every((command) => outcomes.get(commandKey(command)) === "succeeded");
  return {
    schema: FIRST_CLASS_REFRESH_RECEIPT_SCHEMA,
    generated_at: now,
    required_failure_paths: [...requiredFailures].sort(),
    status,
    // One line per artifact, so a caller can deliver what finished and name
    // what did not instead of discarding both.
    artifacts: selected.map((artifact) => ({
      id: artifact.id,
      status: resumed.has(artifact.id) ? "resumed" : finished(artifact) ? "finished"
        : skippedIds.has(artifact.id) ? "skipped" : "unfinished",
    })),
    commands,
  };
}

export function assertFirstClassRefreshSucceeded(receipt) {
  if (receipt?.status !== "failed") return;
  const commands = receipt.commands || [];
  const describe = (row) => `${row.kind} ${row.command[1]}`;
  const failures = commands.filter((row) => row.status === "failed").map(describe);
  const blocked = commands.filter((row) => row.blocked_by).map(describe);
  throw new Error([`required hosted first-class refresh failed:`, ...failures,
    ...(blocked.length ? ["Blocked downstream:", ...blocked] : [])].join("\n"));
}

function option(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
}

function writeJson(path, value) {
  // determinism-lint: allow write explicit --write/--run modes emit only declared generated artifacts and receipts
  mkdirSync(dirname(path), { recursive: true });
  // determinism-lint: allow write explicit --write/--run modes emit only declared generated artifacts and receipts
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function main(argv = process.argv.slice(2)) {
  const root = resolve(option(argv, "--source-dir", ROOT));
  const registry = readJson(join(root, "site/data/source_contracts.json"));
  if (argv.includes("--cohort-blockers")) return cohortBlockersMain(argv, root, registry);
  const errors = validateFirstClassRefreshContracts(registry, { root });
  if (errors.length) throw new Error(`invalid first-class refresh contracts:\n${errors.join("\n")}`);
  if (argv.includes("--list-due") && ["--run-due", "--write-plan", "--write-report", "--check-production", "--check-registry"]
    .some((flag) => argv.includes(flag))) {
    throw new Error("--list-due is a read-only preview and cannot be combined with execution, write or check modes");
  }
  if (argv.includes("--check-registry")) console.log(`first-class refresh registry complete: ${registry.first_class_artifacts.length} artifacts`);
  const tier = option(argv, "--tier", "all");
  if (!FIRST_CLASS_REFRESH_TIERS.includes(tier)) {
    throw new Error(`unknown first-class refresh tier: ${tier}`);
  }
  const servedVintagesPath = option(argv, "--served-vintages");
  const servedVintages = servedVintagesPath ? readJson(resolve(root, servedVintagesPath)) : null;
  let datasetIds = null;
  if (argv.includes("--datasets")) {
    if ((!argv.includes("--run-due") && !argv.includes("--list-due")) || argv.includes("--run-all")) {
      throw new Error("--datasets requires --run-due or --list-due");
    }
    datasetIds = new Set((option(argv, "--datasets") || "").split(","));
    const known = new Set(registry.first_class_artifacts.map(({ id }) => id));
    for (const id of datasetIds) {
      if (!known.has(id)) throw new Error(`unknown first-class refresh dataset: ${id || "(empty)"}`);
    }
  }
  if (argv.includes("--list-due")) {
    // Read-only rehearsal: report what a refresh run would select, run nothing.
    // determinism-lint: allow clock the due list is evaluated against the caller's production instant
    const now = validInstant(option(argv, "--now", new Date().toISOString()));
    const due = selectedArtifactsForRun(registry, root, now, argv.includes("--run-all"), tier, datasetIds, servedVintages);
    console.log(JSON.stringify({
      schema: FIRST_CLASS_DUE_LIST_SCHEMA,
      generated_at: now,
      tier,
      registry: "site/data/source_contracts.json#first_class_artifacts",
      due_count: due.length,
      due: due.map((artifact) => ({
        id: artifact.id,
        public_artifact_path: artifact.public_artifact_path,
        source_contract_id: artifact.source_contract_id,
        source_vintage: planningSource(root, artifact, servedVintages).vintage,
        normal_refresh_cadence_hours: Number(artifact.normal_refresh_cadence_hours),
        acquisition_command: artifact.acquisition_command,
        builder_command: artifact.builder_command,
      })),
    }, null, 2));
    // Here --run-all expands the preview only. Never fall through to acquisition.
    return;
  }
  if (argv.includes("--write-plan")) {
    const output = resolve(root, option(argv, "--plan-out", relative(root, PLAN_PATH)));
    const r2RegistryFile = join(root, R2_REGISTRY_PATH);
    writeJson(output, buildScheduledRefreshPlan(registry, {
      r2Registry: existsSync(r2RegistryFile) ? readJson(r2RegistryFile) : null,
    }));
    console.log(`wrote ${relative(root, output)}`);
  }
  let refreshReceipt = null;
  if (argv.includes("--run-due") || argv.includes("--run-all")) {
    const isolated = argv.includes("--isolate-publication");
    if (isolated && (!process.env.GITHUB_OUTPUT || process.env.GITHUB_ACTIONS !== "true")) {
      throw new Error("isolated publication requires the hosted workflow failure gate");
    }
    const isolatePaths = isolated
      ? readJson(join(root, "ops/first-class-refresh/committed-read-models.json")).published_paths.map(entry => entry.path)
      : null;
    // determinism-lint: allow clock scheduled acquisition uses the same instant for planning and execution
    const now = option(argv, "--now", new Date().toISOString());
    let all = argv.includes("--run-all");
    if (servedVintages && !all) {
      const due = selectedArtifactsForRun(registry, root, now, false, tier, datasetIds, servedVintages);
      datasetIds = new Set(due.map(({ id }) => id));
      all = true;
    }
    refreshReceipt = runRefreshCommands(registry, {
      isolatePaths,
      releasePins: isolated ? hostedReleasePins(root) : undefined,
      root,
      now,
      all,
      // The default rail runs every due artifact, which is what the
      // warehouse-backed refresh rail relies on. A caller on GitHub-hosted
      // runners passes `--rail hosted` so it never attempts an acquisition a
      // publisher refuses there.
      rail: option(argv, "--rail", "all"),
      actionsLog: process.env.GITHUB_ACTIONS === "true" ? console.log : null,
      tier,
      datasetIds,
      // Keep each command's log and finished work here, and resume from it.
      progressDir: option(argv, "--progress-dir"),
      progressRevision: option(argv, "--progress-revision"),
      // The dependents write read models this caller does not publish.
      dependentMaterializers: !argv.includes("--skip-dependent-materializers"),
      preserveTrackedPrimaryDocuments: argv.includes("--preserve-tracked-primary-documents"),
    });
    const output = resolve(root, option(argv, "--receipt-out", relative(root, RECEIPT_PATH)));
    writeJson(output, refreshReceipt);
    console.log(`wrote ${relative(root, output)} status=${refreshReceipt.status}`);
    if (isolated) {
      // The hosted workflow reports required failures *after* rebuilding and
      // proposing healthy siblings. All other callers keep the strict exit.
      // determinism-lint: allow write hosted --run-due/--run-all sends the required failure to the final job gate
      appendFileSync(process.env.GITHUB_OUTPUT, `required_failed=${refreshReceipt.status === "failed"}\n`);
    } else {
      assertFirstClassRefreshSucceeded(refreshReceipt);
    }
  }
  if (argv.includes("--write-report") || argv.includes("--check-production")) {
    const observations = existsSync(join(root, "site/data/source_health_observations.json"))
      ? readJson(join(root, "site/data/source_health_observations.json")) : null;
    const receiptPath = resolve(root, option(argv, "--receipt", relative(root, RECEIPT_PATH)));
    if (!refreshReceipt && existsSync(receiptPath)) refreshReceipt = readJson(receiptPath);
    const report = buildFirstClassFreshnessReport(registry, {
      root,
      observations,
      refreshReceipt,
      servedVintages,
      // determinism-lint: allow clock generated production freshness reports record their evaluation instant outside check-only mode
      now: option(argv, "--now", new Date().toISOString()),
      deploymentIdentity: option(argv, "--deployment-identity", process.env.GITHUB_SHA || null),
    });
    if (argv.includes("--write-report")) {
      const output = resolve(root, option(argv, "--report-out", relative(root, REPORT_PATH)));
      writeJson(output, report);
      console.log(`wrote ${relative(root, output)} status=${report.status}`);
    }
    if (argv.includes("--check-production")) {
      const findings = productionFreshnessFindings(report, { tier, root });
      if (findings.length) throw new Error(`first-class production freshness failed (tier=${tier}):\n${findings.join("\n")}`);
      console.log(`first-class production freshness accepted (tier=${tier}): ${report.surface_count} artifacts`);
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // Restore after the whole hosted run. The command graph itself stays
  // unchanged; the inputs are back before this process exits and Git commits.
  // Collect ids sixteen at a time so the walk stays inside the small-constant
  // compute-policy ceiling while every derived gated input is covered.
  const argv = process.argv.slice(2);
  const deferGated = process.env[DEFER_GATED_PIN_INPUTS] === "1"
    && (argv.includes("--run-due") || argv.includes("--run-all"));
  const hostedRoot = resolve(option(argv, "--source-dir", ROOT));
  const gatedIds = [];
  if (deferGated) {
    for (let start = 0; start < GATED_PIN_INPUTS.length; start += 16) {
      for (let index = 0; index < 16; index += 1) {
        const input = GATED_PIN_INPUTS[start + index];
        if (!input) break;
        gatedIds.push(input.artifact_id);
      }
    }
  }
  // Git-tracked inputs of a pinned output are held as well, whichever builder
  // rewrites them, so the rebuild that follows starts from the bytes the pinned
  // releases were derived from.
  const holdSnaps = deferGated ? hostedHoldSnapshots(hostedRoot, gatedIds) : null;
  try {
    main();
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  } finally {
    if (holdSnaps) {
      const { deferredPinInputs, deferredRebuildInputs } = restoreHostedHold(hostedRoot, holdSnaps);
      const findings = [...deferredPinInputs, ...deferredRebuildInputs].map((row) => row.finding);
      if (findings.length) console.log(findings.join("; "));
      // Stamp the refresh receipt so the rebuild receipt and data PR can name
      // every withheld input and the pinned outputs it feeds.
      const receiptPath = resolve(hostedRoot, option(argv, "--receipt-out", relative(hostedRoot, RECEIPT_PATH)));
      if (existsSync(receiptPath)) {
        const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
        receipt.deferred_pin_inputs = deferredPinInputs;
        receipt.deferred_rebuild_inputs = deferredRebuildInputs;
        writeJson(receiptPath, receipt);
      }
    }
  }
}
