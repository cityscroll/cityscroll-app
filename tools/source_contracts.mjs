import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { COMPILED_RUNTIME_RETIRED_MODULE_DIRECTORY } from "./lib/compiled_runtime_retirement.mjs";

import { validateFirstClassRefreshContracts } from "./first_class_refresh.mjs";
import {
  OBSERVED_SNAPSHOT_ARTIFACTS,
  resolveWarehouseSnapshotObservation,
} from "./warehouse_snapshot_observation.mjs";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const REGISTRY_PATH = fileURLToPath(new URL("../site/data/source_contracts.json", import.meta.url));
export const DOC_PATH = fileURLToPath(new URL("../docs/data-sources.md", import.meta.url));
export const SHAPE_FIXTURE_PATH = fileURLToPath(new URL("../test/fixtures/source_contracts/source-shapes.json", import.meta.url));

const ALLOWED_STATUS = new Set(["live", "build-time", "manual", "disabled"]);
export const ALLOWED_KIND = new Set([
  "socrata",
  "checkbook",
  "arcgis",
  "geosearch",
  "html",
  "mocs-disabled",
  "rss",
  "xlsx",
  "csv",
]);
const ALLOWED_DELIVERY_TIERS = new Set(["inline-at-build", "edge-materialized", "live-only"]);
const ALLOWED_CONTRACT_CLASS = new Set(["ingest", "pointer"]);
const ALLOWED_LANDING_PROBE = new Set(["require", "skip", "bot_blocked", "tolerate_bot_block"]);
const ALLOWED_ENDPOINT_FORMAT = new Set(["js-dump", "json-api"]);
const ALLOWED_STALE_POLICY = new Set(["error", "skip"]);
const ALLOWED_EGRESS_CLASS = new Set(["open", "bot_blocked"]);
const ALLOWED_WAREHOUSE_SNAPSHOT_STATUS = new Set(["materialized"]);
const ALLOWED_FRESHNESS_MODE = new Set([
  "continuous",
  "periodic",
  "historical",
  "manual-conditional",
  "pointer",
]);
const ALLOWED_FRESHNESS_CLOCK_BASIS = new Set([
  "publisher_updated",
  "checked_acquired",
  "manual_condition",
]);
const ALLOWED_HEALTH_PUBLIC_VISIBILITY = new Set(["public", "backstage-only"]);

/**
 * Concrete URL the live monitor should probe. Templates like
 * `/projects/{project_id}` need `probe_endpoint` or `probe_sample_id`.
 */
export function resolveProbeEndpoint(contract) {
  if (contract?.probe_endpoint) return contract.probe_endpoint;
  const endpoint = contract?.endpoint;
  if (!endpoint) return null;
  if (!/\{[a-zA-Z0-9_]+\}/.test(endpoint)) return endpoint;
  const sample = contract.probe_sample_id;
  if (!sample) return null;
  return endpoint.replace(/\{[a-zA-Z0-9_]+\}/g, sample);
}

/**
 * Where a source's retained vintage lives, so a freshness finding can name both
 * clocks: the publisher's own updated stamp and the stamp our retained snapshot
 * carries. A contract may declare the reference directly; otherwise the
 * first-class refresh contract that names the source supplies it.
 */
export function retainedVintageReference(registry, contract) {
  const declared = contract?.freshness_contract?.retained_vintage;
  if (declared?.artifact_path && Array.isArray(declared.vintage_fields) && declared.vintage_fields.length) {
    return {
      artifact_path: declared.artifact_path,
      vintage_fields: [...declared.vintage_fields],
      declared_by: "freshness_contract.retained_vintage",
    };
  }
  const firstClass = (registry?.first_class_artifacts || [])
    .find((entry) => entry?.source_contract_id === contract?.id);
  if (firstClass?.public_artifact_path && firstClass.vintage_fields?.length) {
    return {
      artifact_path: firstClass.public_artifact_path,
      vintage_fields: [...firstClass.vintage_fields],
      declared_by: `first_class_artifacts.${firstClass.id}`,
    };
  }
  return null;
}

/**
 * Read the retained vintage a reference points at. The first declared field
 * that the artifact actually carries wins, matching the first-class rule that
 * an acquisition-moved stamp — never a publisher clock — states our vintage.
 */
export function readRetainedVintage(reference, root = ROOT) {
  if (!reference) return null;
  let artifact;
  try {
    artifact = JSON.parse(readFileSync(join(root, reference.artifact_path), "utf8"));
  } catch {
    return { ...reference, at: null, field: null, error: "artifact unreadable" };
  }
  for (const field of reference.vintage_fields) {
    const value = artifact?.[field];
    if (typeof value === "string" && value.trim()) return { ...reference, at: value, field };
  }
  return { ...reference, at: null, field: null, error: "no declared vintage field present" };
}

export function loadSourceContracts() {
  return JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
}

export function loadSourceContractFixtures() {
  return JSON.parse(readFileSync(SHAPE_FIXTURE_PATH, "utf8"));
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/;

/**
 * A contract may name the publisher column that states the vintage, so the live
 * monitor and the builder that ingests the source read the same declared field
 * instead of two different publisher clocks.
 */
function validatePublisherVintageField(label, contract, freshness) {
  const field = freshness.publisher_vintage_field;
  if (field === undefined) return [];
  const errors = [];
  if (typeof field !== "string" || !field.trim()) {
    errors.push(`${label}: freshness_contract.publisher_vintage_field must be a non-empty string`);
    return errors;
  }
  if (!(contract.required_fields || []).includes(field)) {
    errors.push(`${label}: freshness_contract.publisher_vintage_field ${field} must be a required field`);
  }
  if (freshness.clock_basis !== "publisher_updated") {
    errors.push(`${label}: freshness_contract.publisher_vintage_field needs clock_basis publisher_updated`);
  }
  return errors;
}

/** Where our retained snapshot states its own vintage, for two-clock findings. */
function validateRetainedVintage(label, freshness) {
  const retained = freshness.retained_vintage;
  if (retained === undefined) return [];
  const errors = [];
  if (!retained || typeof retained !== "object") {
    errors.push(`${label}: freshness_contract.retained_vintage must be an object`);
    return errors;
  }
  if (typeof retained.artifact_path !== "string" || !retained.artifact_path.trim()) {
    errors.push(`${label}: freshness_contract.retained_vintage.artifact_path must be a path`);
  }
  if (!Array.isArray(retained.vintage_fields) || !retained.vintage_fields.length
    || retained.vintage_fields.some((field) => typeof field !== "string" || !field.trim())) {
    errors.push(`${label}: freshness_contract.retained_vintage.vintage_fields must be a non-empty string list`);
  }
  return errors;
}

/**
 * A stable-reference pin replaces an absolute age gate on a source whose rows
 * only move when the thing they describe is redrawn. The gate becomes "the
 * publisher has not republished since the vintage we retain", which is the
 * event that actually needs work, so the limit is keyed to the publisher's own
 * updated stamp rather than to a number that re-breaches every so often.
 */
function validateStableReference(label, freshness) {
  const pin = freshness.stable_reference;
  if (pin === undefined) return [];
  const errors = [];
  if (!pin || typeof pin !== "object") {
    errors.push(`${label}: freshness_contract.stable_reference must be an object`);
    return errors;
  }
  for (const field of ["publisher_updated_at", "retained_vintage_at"]) {
    if (!ISO_INSTANT.test(String(pin[field] || ""))) {
      errors.push(`${label}: freshness_contract.stable_reference.${field} must be an ISO instant`);
    }
  }
  if (pin.publisher_updated_at !== pin.retained_vintage_at) {
    errors.push(`${label}: stable_reference pins a publisher vintage we do not retain`);
  }
  for (const field of ["observed_on", "method", "evidence", "recheck"]) {
    if (typeof pin[field] !== "string" || !pin[field].trim()) {
      errors.push(`${label}: freshness_contract.stable_reference missing ${field}`);
    }
  }
  return errors;
}

function validateRepublishContentCheck(label, freshness) {
  const check = freshness.republish_content_check;
  if (check === undefined) return [];
  const errors = [];
  if (!check || typeof check !== "object") {
    errors.push(`${label}: freshness_contract.republish_content_check must be an object`);
    return errors;
  }
  if (check.mode !== "content_digest") {
    errors.push(`${label}: freshness_contract.republish_content_check.mode must be content_digest`);
  }
  if (typeof check.artifact_path !== "string" || !check.artifact_path.trim()) {
    errors.push(`${label}: freshness_contract.republish_content_check.artifact_path must be a path`);
  }
  return errors;
}

export function validateSourceContracts(registry, snapshotOptions) {
  const errors = [];
  if (registry?.schema_version !== 1) errors.push("schema_version must be 1");
  if (!Array.isArray(registry?.contracts) || registry.contracts.length === 0) {
    errors.push("contracts must be a non-empty array");
    return errors;
  }

  const ids = new Set();
  for (const contract of registry.contracts) {
    const label = contract?.id || "(missing id)";
    for (const field of ["id", "name", "owner", "status", "scope", "kind", "landing_page", "publisher_cadence", "product_freshness", "used_for", "delivery_tier"]) {
      if (!contract?.[field]) errors.push(`${label}: missing ${field}`);
    }
    if (ids.has(contract.id)) errors.push(`${label}: duplicate id`);
    ids.add(contract.id);
    if (!ALLOWED_STATUS.has(contract.status)) errors.push(`${label}: invalid status ${contract.status}`);
    if (!ALLOWED_KIND.has(contract.kind)) errors.push(`${label}: invalid kind ${contract.kind}`);
    if (!ALLOWED_DELIVERY_TIERS.has(contract.delivery_tier)) {
      errors.push(`${label}: invalid delivery_tier ${contract.delivery_tier}`);
    }
    if (!Array.isArray(contract.code_references) || contract.code_references.length === 0) {
      errors.push(`${label}: code_references must be non-empty`);
    }

    const freshness = contract.freshness_contract;
    if (!freshness || typeof freshness !== "object") {
      errors.push(`${label}: missing freshness_contract`);
    } else {
      if (!ALLOWED_FRESHNESS_MODE.has(freshness.mode)) {
        errors.push(`${label}: invalid freshness_contract.mode ${freshness.mode}`);
      }
      if (!ALLOWED_FRESHNESS_CLOCK_BASIS.has(freshness.clock_basis)) {
        errors.push(`${label}: invalid freshness_contract.clock_basis ${freshness.clock_basis}`);
      }
      if (["continuous", "periodic"].includes(freshness.mode)) {
        if (!(Number(freshness.max_stale_days) > 0)) {
          errors.push(`${label}: freshness_contract.max_stale_days must be positive`);
        }
      } else if (freshness.max_stale_days !== null) {
        errors.push(`${label}: ${freshness.mode} freshness_contract.max_stale_days must be null`);
      }
      if (
        freshness.mode === "manual-conditional"
        && (typeof freshness.manual_refresh_condition !== "string"
          || !freshness.manual_refresh_condition.trim())
      ) {
        errors.push(`${label}: manual-conditional freshness needs manual_refresh_condition`);
      }
      if (
        freshness.serving_max_age_days !== null
        && !(Number(freshness.serving_max_age_days) > 0)
      ) {
        errors.push(`${label}: freshness_contract.serving_max_age_days must be positive or null`);
      }
      if (freshness.serve_contract_id !== null && typeof freshness.serve_contract_id !== "string") {
        errors.push(`${label}: freshness_contract.serve_contract_id must be a string or null`);
      }
      errors.push(...validatePublisherVintageField(label, contract, freshness));
      errors.push(...validateRetainedVintage(label, freshness));
      errors.push(...validateStableReference(label, freshness));
      errors.push(...validateRepublishContentCheck(label, freshness));
    }

    const healthPolicy = contract.health_policy;
    if (!healthPolicy || typeof healthPolicy !== "object") {
      errors.push(`${label}: missing health_policy`);
    } else {
      if (!ALLOWED_HEALTH_PUBLIC_VISIBILITY.has(healthPolicy.public_visibility)) {
        errors.push(`${label}: invalid health_policy.public_visibility ${healthPolicy.public_visibility}`);
      }
      if (healthPolicy.backstage_detail !== "receipts-and-errors") {
        errors.push(`${label}: health_policy.backstage_detail must be receipts-and-errors`);
      }
      if (healthPolicy.relationship_coverage !== "separate") {
        errors.push(`${label}: health_policy.relationship_coverage must be separate`);
      }
    }

    if (contract.kind === "socrata") {
      if (!/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(contract.dataset_id || "")) {
        errors.push(`${label}: invalid Socrata dataset_id`);
      }
      if (!Array.isArray(contract.required_fields) || contract.required_fields.length === 0) {
        errors.push(`${label}: required_fields must be non-empty`);
      }
      if (!(Number(contract.max_stale_days) > 0)) errors.push(`${label}: max_stale_days must be positive`);
      if (contract.freshness_policy) {
        const policy = contract.freshness_policy;
        if (!(Number(policy.limit_days) > 0)) errors.push(`${label}: freshness_policy.limit_days must be positive`);
        for (const field of ["method", "observed_on", "derivation", "evidence"]) {
          if (!policy[field]) errors.push(`${label}: freshness_policy missing ${field}`);
        }
        if (Number(policy.limit_days) !== Number(contract.max_stale_days)) {
          errors.push(`${label}: freshness_policy.limit_days must match max_stale_days`);
        }
      }
    }
    if (["checkbook", "arcgis", "geosearch", "rss", "xlsx", "csv"].includes(contract.kind) && !contract.endpoint) {
      errors.push(`${label}: missing endpoint`);
    }
    if (contract.kind === "xlsx") {
      if (!Array.isArray(contract.required_fields) || contract.required_fields.length === 0) {
        errors.push(`${label}: required_fields must be non-empty`);
      }
      if (!/\.xlsx(?:$|\?)/i.test(contract.endpoint || "")) {
        errors.push(`${label}: xlsx endpoint must point at an .xlsx workbook`);
      }
    }
    if (contract.kind === "csv") {
      if (!Array.isArray(contract.required_fields) || contract.required_fields.length === 0) {
        errors.push(`${label}: required_fields must be non-empty`);
      }
      if (!/\.csv(?:$|\?)/i.test(contract.endpoint || "")) {
        errors.push(`${label}: csv endpoint must point at a .csv file`);
      }
    }
    if (contract.status === "disabled" && !contract.gap) errors.push(`${label}: disabled sources need a specific gap`);
    if (contract.contract_class && !ALLOWED_CONTRACT_CLASS.has(contract.contract_class)) {
      errors.push(`${label}: invalid contract_class ${contract.contract_class}`);
    }
    if (contract.landing_probe && !ALLOWED_LANDING_PROBE.has(contract.landing_probe)) {
      errors.push(`${label}: invalid landing_probe ${contract.landing_probe}`);
    }
    if (contract.endpoint_format && !ALLOWED_ENDPOINT_FORMAT.has(contract.endpoint_format)) {
      errors.push(`${label}: invalid endpoint_format ${contract.endpoint_format}`);
    }
    if (contract.stale_policy && !ALLOWED_STALE_POLICY.has(contract.stale_policy)) {
      errors.push(`${label}: invalid stale_policy ${contract.stale_policy}`);
    }
    if (contract.egress_class && !ALLOWED_EGRESS_CLASS.has(contract.egress_class)) {
      errors.push(`${label}: invalid egress_class ${contract.egress_class}`);
    }
    if (contract.warehouse_snapshot) {
      const snapshot = contract.warehouse_snapshot;
      if (!ALLOWED_WAREHOUSE_SNAPSHOT_STATUS.has(snapshot.status)) {
        errors.push(`${label}: invalid warehouse_snapshot status ${snapshot.status}`);
      }
      if (OBSERVED_SNAPSHOT_ARTIFACTS[contract.id]) {
        // Policy-only receipt: the observation is read from the validated lookup.
        if (!snapshot.artifact) {
          errors.push(`${label}: warehouse_snapshot needs artifact`);
        }
        errors.push(...resolveWarehouseSnapshotObservation(contract, snapshotOptions).problems);
      } else {
        if (!snapshot.artifact || !snapshot.materialized_at) {
          errors.push(`${label}: warehouse_snapshot needs artifact and materialized_at`);
        }
        if (!(Number(snapshot.row_count) > 0)) {
          errors.push(`${label}: warehouse_snapshot row_count must be positive`);
        }
      }
      if (contract.delivery_tier !== "edge-materialized") {
        errors.push(`${label}: warehouse_snapshot requires edge-materialized delivery`);
      }
    }
    if (contract.endpoint && /\{[a-zA-Z0-9_]+\}/.test(contract.endpoint)) {
      if (!contract.probe_endpoint && !contract.probe_sample_id) {
        errors.push(`${label}: templated endpoint needs probe_endpoint or probe_sample_id`);
      }
    }
    if (contract.auth_token_env && typeof contract.auth_token_env !== "string") {
      errors.push(`${label}: auth_token_env must be a string env var name`);
    }
  }
  if (Object.hasOwn(registry, "first_class_artifacts")) {
    errors.push(...validateFirstClassRefreshContracts(registry));
  }
  return errors;
}

export function contractIdentifier(contract) {
  if (contract.kind === "socrata") return contract.dataset_id;
  if (contract.kind === "checkbook") return contract.data_type;
  if (contract.kind === "arcgis") {
    return new URL(contract.endpoint).pathname.split("/arcgis/rest/services/")[1] || "";
  }
  if (contract.kind === "geosearch") return new URL(contract.endpoint).pathname.replace(/^\/+/, "");
  if (contract.kind === "html") {
    return new URL(contract.landing_page).pathname.split("/").filter(Boolean).at(-1) || "";
  }
  if (contract.kind === "mocs-disabled") return contract.legacy_dataset_ids.join("|");
  if (contract.kind === "rss") return new URL(contract.endpoint).pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  if (contract.kind === "xlsx") {
    return new URL(contract.endpoint).pathname.replace(/^\/+/, "");
  }
  if (contract.kind === "csv") {
    return new URL(contract.endpoint).pathname.replace(/^\/+/, "");
  }
  return "";
}

export function validateSourceContractFixtures(registry, fixtures) {
  const errors = [];
  if (fixtures?.schema_version !== 1) errors.push("source-shape fixture schema_version must be 1");
  if (!fixtures?.observed_on || !Number.isFinite(Date.parse(fixtures.observed_on))) {
    errors.push("source-shape fixtures need an observed_on date");
  }
  if (!Array.isArray(fixtures?.sources)) {
    errors.push("source-shape fixtures must contain a sources array");
    return errors;
  }

  const byId = new Map();
  for (const fixture of fixtures.sources) {
    if (!fixture?.id) {
      errors.push("source-shape fixture is missing id");
      continue;
    }
    if (byId.has(fixture.id)) errors.push(`${fixture.id}: duplicate source-shape fixture`);
    byId.set(fixture.id, fixture);
  }

  for (const contract of registry.contracts || []) {
    const fixture = byId.get(contract.id);
    if (!fixture) {
      errors.push(`${contract.id}: missing recorded source-shape fixture`);
      continue;
    }
    byId.delete(contract.id);
    if (fixture.kind !== contract.kind) {
      errors.push(`${contract.id}: fixture kind ${fixture.kind} does not match ${contract.kind}`);
    }
    if (fixture.identifier !== contractIdentifier(contract)) {
      errors.push(`${contract.id}: fixture identifier does not match the registry`);
    }

    const fields = new Set(fixture.fields || []);
    const missing = (contract.required_fields || []).filter((field) => !fields.has(field));
    if (missing.length) errors.push(`${contract.id}: fixture is missing fields ${missing.join(", ")}`);

    if (contract.kind === "socrata") {
      // "filter" is a Socrata filtered view of a dataset — still tabular JSON.
      if (!["dataset", "table", "filter"].includes(fixture.asset_type)) {
        errors.push(`${contract.id}: fixture is not tabular Socrata metadata`);
      }
      if (fixture.sample_type !== "array<object>") {
        errors.push(`${contract.id}: fixture does not record a tabular JSON sample`);
      }
    } else if (contract.kind === "checkbook" && fixture.response_type !== "xml-recordset") {
      errors.push(`${contract.id}: fixture does not record a Checkbook XML recordset`);
    } else if (contract.kind === "arcgis") {
      if (fixture.asset_type !== "Feature Layer" || fixture.sample_type !== "FeatureCollection") {
        errors.push(`${contract.id}: fixture does not record a tabular ArcGIS feature layer`);
      }
    } else if (contract.kind === "geosearch" && fixture.response_type !== "FeatureCollection") {
      errors.push(`${contract.id}: fixture does not record a GeoSearch FeatureCollection`);
    } else if (contract.kind === "html" && fixture.response_type !== "text/html") {
      errors.push(`${contract.id}: fixture does not record an HTML publication`);
    } else if (contract.kind === "rss" && fixture.response_type !== "application/rss+xml") {
      errors.push(`${contract.id}: fixture does not record an RSS feed`);
    } else if (contract.kind === "xlsx") {
      if (
        fixture.response_type
        !== "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      ) {
        errors.push(`${contract.id}: fixture does not record an XLSX workbook`);
      }
      if (!Array.isArray(fixture.headers) || fixture.headers.length === 0) {
        errors.push(`${contract.id}: xlsx fixture needs numeric/header shape headers`);
      }
    } else if (contract.kind === "csv") {
      if (fixture.response_type !== "text/csv") {
        errors.push(`${contract.id}: fixture does not record a CSV publication`);
      }
      if (!Array.isArray(fixture.headers) || fixture.headers.length === 0) {
        errors.push(`${contract.id}: csv fixture needs header shape headers`);
      }
    } else if (contract.kind === "mocs-disabled") {
      if (
        fixture.configured_asset_type !== "href"
        || fixture.configured_status !== 403
        || fixture.documented_status !== 404
      ) {
        errors.push(`${contract.id}: fixture does not record the retired MOCS field case`);
      }
    }
  }

  for (const id of byId.keys()) errors.push(`${id}: source-shape fixture has no registry contract`);
  return errors;
}

function mdCell(value) {
  return String(value || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function sourceRef(contract) {
  const machine = contract.dataset_id
    ? ` \`${contract.dataset_id}\``
    : contract.data_type
      ? ` \`${contract.data_type}\``
      : "";
  return `[${contract.name}](${contract.landing_page})${machine}`;
}

export function awardCoverage(registryEntries) {
  const entries = Object.entries(registryEntries);
  const abo = entries.filter(([, value]) => value.kind === "abo");
  return {
    aliases: abo.length,
    authorities: new Set(abo.map(([, value]) => value.authority)).size,
    sourcePairs: new Set(abo.map(([, value]) => `${value.dataset}:${value.authority}`)).size,
    nycha: entries.filter(([, value]) => value.kind === "checkbook-nycha").length,
    absent: entries.filter(([, value]) => value.kind === "absent").length,
    datasets: [...new Set(abo.map(([, value]) => value.dataset))].sort(),
  };
}

export function renderSourceDocument(registry, coverage) {
  const aboResidual = registry.contracts.find((contract) =>
    contract.id === "abo-local-authorities"
  )?.join_measurement;
  const rows = registry.contracts.map((contract) => {
    const source = sourceRef(contract);
    const freshness = `${contract.publisher_cadence}. ${contract.product_freshness}`;
    return `| ${mdCell(contract.status)} | ${mdCell(contract.delivery_tier)} | ${source} | ${mdCell(contract.used_for)} | ${mdCell(freshness)} |`;
  });
  return [
    "<!-- Generated by tools/generate_source_docs.mjs from site/data/source_contracts.json. Do not edit by hand. -->",
    "",
    "# CityScroll source contracts",
    "",
    "This ledger names each civic-data source used by the live product or a committed build.",
    "The machine-readable registry is the source of truth. A source marked **live** must expose",
    "its contracted fields and pass its freshness limit. Manual and disabled sources are kept",
    "visible so a webpage or broken identifier cannot be mistaken for a working feed.",
    "Acquisition status and product delivery tier are independent of warehouse retention and",
    "production D1 `source_records` coverage. Warehouse snapshots therefore document product",
    "materialization only; they never imply immutable observation coverage.",
    "",
    "| Status | Delivery tier | Source | Product use | Publisher and product freshness |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    "## Measured freshness policies",
    "",
    "Freshness limits are source-specific. The entries below record the publisher metadata",
    "measurement used to calibrate a limit; sources without a measured entry retain their",
    "existing contract limit until a cadence measurement is available.",
    "",
    "| Source | Limit | Measurement |",
    "|---|---:|---|",
    ...registry.contracts
      .filter((contract) => contract.freshness_policy)
      .map((contract) => `| ${mdCell(contract.name)} | ${contract.freshness_policy.limit_days} days | ${mdCell(contract.freshness_policy.derivation)} |`),
    "",
    "## External-award coverage",
    "",
    `The runtime registry maps ${coverage.aliases} City Record agency names to ${coverage.authorities} distinct Authorities Budget Office authorities (${coverage.sourcePairs} distinct dataset-and-authority pulls) across \`${coverage.datasets.join("`, `")}\`. It also contains ${coverage.nycha} exact NYCHA mapping and ${coverage.absent} explicit gaps. ABO rows remain authority-scoped: the measured residual bridge joined ${aboResidual?.rates?.labeled_residual?.joined ?? 0}/${aboResidual?.rates?.labeled_residual?.total ?? 0} notices and is stopped below the ${Math.round((aboResidual?.usefulness_threshold ?? 0.3) * 100)}% usefulness and ${Math.round((aboResidual?.fuzzy_precision_floor ?? 0.95) * 100)}% precision gates, so no notice-level edge is published.`,
    "",
    "## Procurement-plan materialization",
    "",
    "The official FY2027 Local Law 63 and Local Law 1 index pages publish per-agency XLSX",
    "plans rather than one stable table. The host-side collector treats those index pages as",
    "manifests: it rate-limits requests, checkpoints each workbook, records content hashes, and",
    "normalizes plan rows into warehouse tables. Capital budget and schedule rows come separately",
    "from `fb86-vt7u`. The production payload contains 11,566 MOCS rows and 50,000 capital-project",
    "rows. Its six independent 100-row City Record/PASSPort bridge samples each measured 0%, so",
    "the 30% stop rules emit no bridge edges and the dependent reader remains inert.",
    "",
    "## Verification",
    "",
    "Run:",
    "",
    "```sh",
    "node tools/verify_source_contracts.mjs",
    "node tools/generate_source_docs.mjs --check",
    // determinism-lint: allow external-data this is documentation for the opt-in scheduled monitor, not a check-mode invocation
    "node tools/verify_source_contracts.mjs --live",
    "```",
    "",
    "The first command validates the registry against committed source-shape fixtures without",
    "network access. Pull-request CI requires that deterministic check. A daily scheduled workflow",
    "runs the live verifier for source type, required fields, bounded sample rows, and declared",
    "freshness metadata; it opens or updates an issue when the upstream contract drifts. The live",
    "check also rechecks the official MOCS index pages and the Capital Projects Dashboard, so a",
    "publisher-shape change becomes an explicit contract review instead of silently changing product",
    "behavior.",
    "",
  ].join("\n");
}

// Paths a retirement left in registries without keeping the file: offline
// acquisition code, and the browser modules now shipped in the compiled runtime.
const RETIRED_ACQUISITION_PREFIXES = [
  "warehouse/scripts",
  "warehouse/datasets.v0.json",
  COMPILED_RUNTIME_RETIRED_MODULE_DIRECTORY,
];

function trimTrailingSlash(value) {
  let out = String(value);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function retiredR2Paths() {
  const registryUrl = new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url);
  if (!existsSync(registryUrl)) return [...RETIRED_ACQUISITION_PREFIXES];
  try {
    const reg = JSON.parse(readFileSync(registryUrl, "utf8"));
    return [
      ...RETIRED_ACQUISITION_PREFIXES,
      ...(reg.datasets || [])
        .filter((d) => d?.git_commit === false)
        .flatMap((d) => d.paths || [])
        .map(trimTrailingSlash),
    ];
  } catch {
    return [...RETIRED_ACQUISITION_PREFIXES];
  }
}

function isRetiredR2Reference(refPath, prefixes) {
  const clean = String(refPath || "").replace(/^\.\//, "").replace(/\/+$/, "");
  const candidates = clean.startsWith("site/") ? [clean] : [clean, `site/${clean}`];
  return candidates.some((cand) => prefixes.some((prefix) => cand === prefix || cand.startsWith(`${prefix}/`)));
}

/** Offline acquisition paths this retirement left in registries without keeping the file. */
export function isRetiredAcquisitionPath(refPath) {
  const clean = String(refPath || "").replace(/^\.\//, "").replace(/\/+$/, "");
  return RETIRED_ACQUISITION_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`));
}

export function verifyCodeReferences(registry) {
  const errors = [];
  const retiredPrefixes = retiredR2Paths();
  for (const contract of registry.contracts) {
    for (const reference of contract.code_references || []) {
      let source;
      try {
        const repositoryPath = new URL(`../${reference.path}`, import.meta.url);
        const publicTreePath = new URL(`../site/${reference.path}`, import.meta.url);
        source = readFileSync(
          existsSync(repositoryPath) ? repositoryPath : publicTreePath,
          "utf8",
        );
      } catch {
        if (isRetiredR2Reference(reference.path, retiredPrefixes)) continue;
        errors.push(`${contract.id}: missing code reference ${reference.path}`);
        continue;
      }
      if (!source.includes(reference.contains)) {
        errors.push(`${contract.id}: ${reference.path} no longer contains ${JSON.stringify(reference.contains)}`);
      }
    }
  }
  return errors;
}

export function classifyMocsFieldCase(metadata, configuredResponse, documentedResponse) {
  return {
    configuredNonTabular:
      metadata?.assetType === "href"
      && Array.isArray(metadata?.columns)
      && metadata.columns.length === 0
      && configuredResponse?.status === 403
      && /non-tabular/i.test(configuredResponse?.body?.message || ""),
    documentedMissing:
      documentedResponse?.status === 404
      && documentedResponse?.body?.code === "dataset.missing",
  };
}
