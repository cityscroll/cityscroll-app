// One Land generation spans a tracked defaults document and the pinned catalog
// and ZAP inputs that cite it. The hosted rail keeps the last verified pair.
// This module decides whether a warehouse run may advance every member, and
// which prior generation to keep when it must not.
import { createHash } from "node:crypto";

import { PUBLISHED_ACQUISITION_SOURCES } from "./published_source_acquisition.mjs";

export const LAND_DEFAULT_PATH = "site/data/land_default_ulurp.json";
export const LAND_CATALOG_PATH = "site/data/land_project_catalog.json";
export const ZAP_PROJECTS_PATH = "site/data/zap_projects_warehouse_lookup.json";
export const ZAP_BBL_PATH = "site/data/zap_bbl_warehouse_lookup.json";
export const LOOKUP_TAIL_PIN = "ops/first-class-refresh/lookup-tail-release-pin.json";
export const ORG_ENTITY_GEO_PIN = "ops/first-class-refresh/org-entity-geo-release-pin.json";
export const MEETINGS_PIN = "ops/first-class-refresh/meetings-release-pin.json";

// The catalog step already runs this command. It acquires the published-source
// artifacts, so those ids are scheduled without a second fetch.
export const PUBLISHED_SOURCE_OWNER = "tools/refresh_published_source_acquisitions.mjs";
export const PUBLISHED_SOURCE_ARTIFACT_IDS = Object.freeze(
  Object.values(PUBLISHED_ACQUISITION_SOURCES).map((row) => row.artifactId),
);

// Evening publication of retained pin generations. The command reads the
// checkout and the existing publisher. It does not open a new network read.
export const RETAINED_PIN_OWNER = "tools/refresh_retained_pin_generations.mjs";
// District activity is not a first-class artifact. The warehouse data pull
// request publishes it only after rebuilding from the rules snapshot it is
// about to commit, then splices this pin. It is not part of the retained
// artifact-id schedule check.
export const DISTRICT_ACTIVITY_PIN_DATASET = Object.freeze({
  dataset_id: "district-activity",
  artifact_id: "district-activity",
  pin: ORG_ENTITY_GEO_PIN,
  path: "site/data/district_activity.json",
  vintage_field: "built_at",
});

export const RETAINED_PIN_DATASETS = Object.freeze([
  Object.freeze({ artifact_id: "address-geography-refresh", dataset_id: "meeting-geography-backfill", pin: MEETINGS_PIN, path: "site/data/meeting-geography-backfill/manifest.json" }),
  Object.freeze({ artifact_id: "agency-constellation", dataset_id: "agency-constellation-lookup", pin: LOOKUP_TAIL_PIN, path: "site/data/agency_constellation_lookup.json" }),
  Object.freeze({ artifact_id: "community-board-budget-register", dataset_id: "community-board-budget-register", pin: MEETINGS_PIN, path: "site/data/community_board_budget_register.json" }),
  Object.freeze({ artifact_id: "community-board-geography", dataset_id: "community-board-geography-lookup", pin: LOOKUP_TAIL_PIN, path: "site/data/community_board_geography_lookup.json" }),
  Object.freeze({ artifact_id: "official-cfb-influence", dataset_id: "official-cfb-influence-lookup", pin: LOOKUP_TAIL_PIN, path: "site/data/official_cfb_influence_lookup.json" }),
  Object.freeze({ artifact_id: "people-organizations", dataset_id: "people-organizations-read-model", pin: LOOKUP_TAIL_PIN, path: "site/data/people_organizations_read_model.json" }),
  Object.freeze({ artifact_id: "person-hub", dataset_id: "person-hub-lookup", pin: LOOKUP_TAIL_PIN, path: "site/data/person_hub_lookup.json" }),
  Object.freeze({ artifact_id: "official-roll-call-session", dataset_id: "person-votes-lookup", pin: LOOKUP_TAIL_PIN, path: "site/data/person_votes_lookup.json" }),
  Object.freeze({ artifact_id: "property-resident", dataset_id: "property-resident-snapshot", pin: LOOKUP_TAIL_PIN, path: "site/data/property_resident_snapshot.json" }),
  Object.freeze({ artifact_id: "shared-meetings", dataset_id: "shared-meeting-read-model", pin: MEETINGS_PIN, path: "site/data/shared_meeting_read_model.json" }),
  Object.freeze({ artifact_id: "staffing-exams", dataset_id: "staffing-exams", pin: LOOKUP_TAIL_PIN, path: "site/data/staffing_exams.json" }),
  // The exam builder refreshes its source snapshots beside the artifact. Both
  // releases must advance together or a pinned rebuild loses reproducibility.
  Object.freeze({ artifact_id: "staffing-exams", dataset_id: "exam-sources", pin: LOOKUP_TAIL_PIN, path: "site/data/exam_sources/annual_schedule.json" }),
]);

// Retained derived lookups that pull-request freshness gates rebuild from
// pinned releases. The evening publisher may restamp these inputs locally
// without publishing them; publishing the derived lookup then fails CI. Each
// row names the pin dataset and path that must already match before upload.
export const PASSPORT_GRAPH_PINNED_PATH = "site/data/entity_intelligence_shards/passport_graph.json";

export const RETAINED_DERIVED_PINNED_INPUTS = Object.freeze({
  "agency-constellation-lookup": Object.freeze([
    Object.freeze({
      pin: ORG_ENTITY_GEO_PIN,
      dataset_id: "entity-intelligence-lookup",
      path: "site/data/entity_intelligence_lookup.json",
    }),
    Object.freeze({
      pin: LOOKUP_TAIL_PIN,
      dataset_id: "entity-intelligence-shards-passport-graph",
      path: PASSPORT_GRAPH_PINNED_PATH,
    }),
  ]),
});
// Git artifacts that share an acquisition with a pinned dataset. The same
// evening command owns them. A failure of either side does not rewrite the other.
export const RETAINED_PIN_GIT_COMPANIONS = Object.freeze([
  Object.freeze({ artifact_id: "meeting-notices", path: "site/data/meeting_notice_materialization.json", dataset_id: "shared-meeting-read-model" }),
  Object.freeze({ artifact_id: "property-domain", path: "site/data/property_domain_observations.json", dataset_id: "property-resident-snapshot" }),
]);
export const RETAINED_PIN_ARTIFACT_IDS = Object.freeze([
  ...RETAINED_PIN_DATASETS.map((row) => row.artifact_id),
  ...RETAINED_PIN_GIT_COMPANIONS.map((row) => row.artifact_id),
]);

// Defaults are built before either ZAP input and before the catalog. Consumers
// are separate commands so a catalog failure cannot be described as a map or
// authority success.
export const LAND_BUILDERS = Object.freeze([
  Object.freeze(["tools/build_batch_precompute_snapshots.mjs", "--land-only"]),
  Object.freeze(["tools/build_zap_bbl_warehouse_lookup.mjs", "--all"]),
  // determinism-lint: allow external-data command catalog for the land publisher; --check never runs these
  Object.freeze(["tools/build_zap_warehouse_lookup.mjs", "--from-soda"]),
  Object.freeze(["tools/build_land_project_catalog.mjs"]),
]);

export const LAND_LINKED_DATASETS = Object.freeze([
  Object.freeze({
    dataset_id: "zap-bbl-warehouse-lookup",
    path: ZAP_BBL_PATH,
    pin: ORG_ENTITY_GEO_PIN,
    vintage_field: "materialized_at",
  }),
  Object.freeze({
    dataset_id: "zap-projects-warehouse-lookup",
    path: ZAP_PROJECTS_PATH,
    pin: LOOKUP_TAIL_PIN,
    vintage_field: "materialized_at",
  }),
  Object.freeze({
    dataset_id: "land-project-catalog",
    path: LAND_CATALOG_PATH,
    pin: LOOKUP_TAIL_PIN,
    vintage_field: "generated_at",
  }),
]);

// Rehydrate, then prove the catalog, place membership, map, search, and evidence
// still describe this generation. A failing check keeps the previous generation.
export const LAND_VERIFICATION = Object.freeze([
  // Keyword search below reads the shared procurement read model.
  Object.freeze(["tools/hydrate_r2_inputs.mjs", "--disposable-tree", "--include-procurement"]),
  Object.freeze(["tools/build_land_project_catalog.mjs", "--check"]),
  Object.freeze(["tools/land_place_refresh.mjs", "--check"]),
  Object.freeze(["tools/build_land_project_map_points.mjs"]),
  Object.freeze(["tools/build_land_project_map_points.mjs", "--check"]),
  Object.freeze(["tools/build_land_authority_summary.mjs"]),
  Object.freeze(["tools/build_land_authority_summary.mjs", "--check"]),
  Object.freeze(["tools/build_keyword_search_index.mjs"]),
  Object.freeze(["tools/build_keyword_search_index.mjs", "--check"]),
  Object.freeze(["worker/scripts/build_remote_mcp_evidence.mjs"]),
  Object.freeze(["worker/scripts/build_remote_mcp_evidence.mjs", "--check"]),
]);

export const LAND_GIT_PATHS = Object.freeze([
  LAND_DEFAULT_PATH,
  "site/data/land_project_map_points.json",
  "site/data/land_project_map_points_receipt.json",
  "site/data/land_authority_summary.json",
  "site/data/land_authority_summary_receipt.json",
  "artifacts/capability-spine/remote-mcp.json",
  LOOKUP_TAIL_PIN,
  ORG_ENTITY_GEO_PIN,
]);

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function commandKey(command) {
  return JSON.stringify(command || []);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findDatasetMarker(text, datasetId, fromIndex = 0) {
  const pattern = new RegExp(`"dataset_id"\\s*:\\s*${escapeRegExp(JSON.stringify(datasetId))}`, "g");
  pattern.lastIndex = fromIndex;
  return pattern.exec(text);
}

// Replace one dataset's release id and file digest without rewriting the other
// rows of a pin document.
export function updatePinText(text, datasetId, { release_id: releaseId, sha256, bytes }) {
  const match = findDatasetMarker(text, datasetId);
  if (!match) return null;
  const start = match.index;
  const rest = text.slice(start + match[0].length);
  const nextRel = rest.search(/"dataset_id"\s*:/);
  const sliceEnd = nextRel === -1 ? text.length : start + match[0].length + nextRel;
  const slice = text.slice(start, sliceEnd);
  const next = slice
    .replace(/"release_id"\s*:\s*"[^"]+"/, `"release_id": ${JSON.stringify(releaseId)}`)
    .replace(/"sha256"\s*:\s*"[a-f0-9]{64}"/, `"sha256": ${JSON.stringify(sha256)}`)
    .replace(/"bytes"\s*:\s*\d+/, `"bytes": ${bytes}`);
  return text.slice(0, start) + next + text.slice(sliceEnd);
}

// Where one dataset object starts and ends in a pin document, or null when the
// document does not hold exactly that object.
function pinDatasetSpan(text, datasetId) {
  const match = findDatasetMarker(text, datasetId);
  if (!match) return null;
  const objStart = text.lastIndexOf("{", match.index);
  if (objStart < 0) return null;
  let depth = 0;
  let objEnd = -1;
  for (let i = objStart; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === '"') break;
        i += 1;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        objEnd = i + 1;
        break;
      }
    }
  }
  if (objEnd < 0) return null;
  const slice = text.slice(objStart, objEnd);
  const keyMatches = slice.match(/"dataset_id"\s*:/g) || [];
  if (!findDatasetMarker(slice, datasetId) || keyMatches.length !== 1) return null;
  return { start: objStart, end: objEnd };
}

// Replace one dataset object and leave every other byte of the pin document.
export function splicePinDataset(text, datasetId, dataset) {
  const span = pinDatasetSpan(text, datasetId);
  if (!span) return null;
  return text.slice(0, span.start) + JSON.stringify(dataset) + text.slice(span.end);
}

// Give one dataset object the bytes it has in another copy of the same pin
// document, and leave every other byte. A row put back this way is the row
// `from` holds, spacing included, so a pin file with no other change is the
// file it was.
export function restorePinDataset(text, datasetId, from) {
  const span = pinDatasetSpan(text, datasetId);
  const source = pinDatasetSpan(from, datasetId);
  if (!span || !source) return null;
  return text.slice(0, span.start) + from.slice(source.start, source.end) + text.slice(span.end);
}

function gap(datasetId, reason) {
  return { dataset_id: datasetId, reason };
}

function readVintage(text, field) {
  try {
    const value = JSON.parse(text)?.[field];
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

/**
 * Bind the tracked defaults digest to the catalog generation and to both ZAP
 * inputs. The catalog already records the defaults and warehouse digests. The
 * BBL input has no catalog field, so its digest is bound in the same decision
 * record and must travel with the other two.
 */
export function bindLandGeneration({ defaultsText, catalogText, zapProjectsText, zapBblText }) {
  const gaps = [];
  let catalog;
  try {
    catalog = JSON.parse(catalogText);
  } catch {
    catalog = null;
  }
  if (!catalog || typeof catalog !== "object") {
    gaps.push(gap("land-project-catalog", "moved_dependency"));
  }
  const defaultsSha = sha256Hex(defaultsText);
  const projectsSha = sha256Hex(zapProjectsText);
  const bblSha = sha256Hex(zapBblText);
  const sources = catalog?.sources || {};
  const defaultsSource = sources.defaults || {};
  const warehouseSource = sources.warehouse || {};
  if (catalog) {
    if (defaultsSource.path !== LAND_DEFAULT_PATH) gaps.push(gap("land-default", "moved_dependency"));
    else if (defaultsSource.sha256 !== defaultsSha) gaps.push(gap("land-default", "mismatched_digest"));
    if (warehouseSource.path !== ZAP_PROJECTS_PATH) gaps.push(gap("zap-projects-warehouse-lookup", "moved_dependency"));
    else if (warehouseSource.sha256 !== projectsSha) gaps.push(gap("zap-projects-warehouse-lookup", "mismatched_digest"));
    const bblSource = sources.bbl;
    if (bblSource && (bblSource.path !== ZAP_BBL_PATH || bblSource.sha256 !== bblSha)) {
      gaps.push(gap("zap-bbl-warehouse-lookup", bblSource.path !== ZAP_BBL_PATH ? "moved_dependency" : "mismatched_digest"));
    }
  }
  const generatedAt = readVintage(defaultsText, "generated_at");
  const projectsAt = readVintage(zapProjectsText, "materialized_at");
  const bblAt = readVintage(zapBblText, "materialized_at");
  if (!generatedAt) gaps.push(gap("land-default", "missing_vintage"));
  if (!projectsAt) gaps.push(gap("zap-projects-warehouse-lookup", "missing_vintage"));
  if (!bblAt) gaps.push(gap("zap-bbl-warehouse-lookup", "missing_vintage"));
  const catalogSha = sha256Hex(catalogText);
  return {
    ok: gaps.length === 0,
    gaps,
    binding: {
      defaults: { path: LAND_DEFAULT_PATH, sha256: defaultsSha, generated_at: generatedAt },
      catalog: {
        path: LAND_CATALOG_PATH,
        sha256: catalogSha,
        bytes: Buffer.byteLength(catalogText),
        content_id: catalog?.generation?.content_id || null,
        defaults_sha256: defaultsSource.sha256 || null,
        warehouse_sha256: warehouseSource.sha256 || null,
        generated_at: readVintage(catalogText, "generated_at"),
      },
      zap_projects: {
        path: ZAP_PROJECTS_PATH,
        sha256: projectsSha,
        bytes: Buffer.byteLength(zapProjectsText),
        materialized_at: projectsAt,
        defaults_sha256: defaultsSha,
      },
      zap_bbl: {
        path: ZAP_BBL_PATH,
        sha256: bblSha,
        bytes: Buffer.byteLength(zapBblText),
        materialized_at: bblAt,
        defaults_sha256: defaultsSha,
      },
    },
  };
}

export function observedAtFor(binding, datasetId) {
  if (datasetId === "land-project-catalog") return binding.catalog.generated_at;
  if (datasetId === "zap-projects-warehouse-lookup") return binding.zap_projects.materialized_at;
  if (datasetId === "zap-bbl-warehouse-lookup") return binding.zap_bbl.materialized_at;
  return null;
}

function expectedFile(binding, dataset) {
  if (dataset.dataset_id === "land-project-catalog") return binding.catalog;
  if (dataset.dataset_id === "zap-projects-warehouse-lookup") return binding.zap_projects;
  return binding.zap_bbl;
}

function clonePins(pins) {
  return Object.fromEntries(Object.entries(pins).map(([path, pin]) => [path, structuredClone(pin)]));
}

/**
 * Advance pin rows only when every linked publication matches the bound
 * digest. A moved dependency, mismatched digest, upload failure, or failed
 * check returns the original pins and names the dataset that stopped the set.
 * Other rows in the same pin stay in place.
 */
export function proposeLandLinkedGeneration({ bindingResult, publications = {}, pins, checks = [] }) {
  const original = clonePins(pins);
  const gaps = [...(bindingResult?.gaps || [])];
  if (!bindingResult?.ok) {
    return { propose: false, status: "gap", gaps, pins: original, rollbacks: [], stage_paths: [] };
  }
  const binding = bindingResult.binding;
  for (const dataset of LAND_LINKED_DATASETS) {
    const publication = publications[dataset.dataset_id];
    const expected = expectedFile(binding, dataset);
    // A stopped set names the dataset that failed. Later members were not
    // dropped and are not a second gap.
    if (!publication) {
      if (!gaps.length) gaps.push(gap(dataset.dataset_id, "upload_failure"));
      continue;
    }
    if (publication.ok === false) {
      gaps.push(gap(dataset.dataset_id, publication.reason || "upload_failure"));
      continue;
    }
    const file = (publication.files || []).find((entry) => entry.path === dataset.path);
    if (!file || file.sha256 !== expected.sha256 || file.bytes !== expected.bytes) {
      gaps.push(gap(dataset.dataset_id, "mismatched_digest"));
      continue;
    }
    if (!publication.release_id) gaps.push(gap(dataset.dataset_id, "upload_failure"));
  }
  for (const check of checks) {
    if (check.status !== 0) gaps.push(gap(check.dataset_id || "land-project-catalog", check.reason || "check_failed"));
  }
  const rollbacks = LAND_LINKED_DATASETS.filter((dataset) => {
    const publication = publications[dataset.dataset_id];
    return publication?.ok && publication.changed && publication.previous_release_id;
  }).map((dataset) => ({
    dataset_id: dataset.dataset_id,
    release_id: publications[dataset.dataset_id].previous_release_id,
  }));
  if (gaps.length) {
    return { propose: false, status: "gap", gaps, pins: original, rollbacks, stage_paths: [] };
  }
  const next = clonePins(pins);
  const stage = new Set();
  let advanced = false;
  for (const dataset of LAND_LINKED_DATASETS) {
    const pin = next[dataset.pin];
    const row = pin?.datasets?.find((entry) => entry.dataset_id === dataset.dataset_id);
    const expected = expectedFile(binding, dataset);
    const publication = publications[dataset.dataset_id];
    if (!row?.files?.some((file) => file.path === dataset.path)) {
      return {
        propose: false,
        status: "gap",
        gaps: [gap(dataset.dataset_id, "moved_dependency")],
        pins: original,
        rollbacks,
        stage_paths: [],
      };
    }
    const file = row.files.find((entry) => entry.path === dataset.path);
    if (file.sha256 !== expected.sha256 || file.bytes !== expected.bytes || row.release_id !== publication.release_id) {
      file.sha256 = expected.sha256;
      file.bytes = expected.bytes;
      row.release_id = publication.release_id;
      stage.add(dataset.pin);
      advanced = true;
    }
  }
  if (advanced) stage.add(LAND_DEFAULT_PATH);
  return {
    propose: true,
    status: advanced ? "proposed" : "unchanged",
    gaps: [],
    pins: next,
    rollbacks: [],
    stage_paths: [...stage],
  };
}

function sameFiles(left = [], right = []) {
  if (left.length !== right.length) return false;
  return left.every((file, index) => {
    const other = right[index];
    return other && file.path === other.path && file.sha256 === other.sha256 && file.bytes === other.bytes;
  });
}

/**
 * Advance each retained pin dataset on its own. A moved dependency, missing
 * source age, upload failure, or mismatched digest keeps that dataset's prior
 * release and does not rewrite any other row.
 */
export function proposeRetainedPinGenerations({ pins, attempts = [] }) {
  const original = clonePins(pins);
  const next = clonePins(pins);
  const gaps = [];
  const rollbacks = [];
  const stage = new Set();
  for (const attempt of attempts) {
    const datasetId = attempt.dataset_id;
    const pin = next[attempt.pin];
    const row = pin?.datasets?.find((entry) => entry.dataset_id === datasetId);
    const prior = original[attempt.pin]?.datasets?.find((entry) => entry.dataset_id === datasetId);
    if (!row?.files?.length || !prior) {
      gaps.push(gap(datasetId, "moved_dependency"));
      continue;
    }
    if (attempt.missing) {
      gaps.push(gap(datasetId, "moved_dependency"));
      continue;
    }
    const localFiles = attempt.files || [];
    if (!localFiles.length) {
      gaps.push(gap(datasetId, "moved_dependency"));
      continue;
    }
    if (sameFiles(prior.files, localFiles)) continue;
    const publication = attempt.publication;
    const uploaded = Boolean(publication?.changed && publication.previous_release_id);
    const remember = () => {
      if (uploaded) rollbacks.push({ dataset_id: datasetId, release_id: publication.previous_release_id });
    };
    if (!attempt.observed_at) {
      gaps.push(gap(datasetId, "missing_vintage"));
      remember();
      continue;
    }
    if (!publication || publication.ok === false) {
      gaps.push(gap(datasetId, publication?.reason || "upload_failure"));
      remember();
      continue;
    }
    if (!publication.release_id || !sameFiles(publication.files, localFiles)) {
      gaps.push(gap(datasetId, "mismatched_digest"));
      remember();
      continue;
    }
    row.release_id = publication.release_id;
    row.files = localFiles.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes }));
    stage.add(attempt.pin);
  }
  const status = gaps.length ? (stage.size ? "partial" : "gap") : (stage.size ? "proposed" : "unchanged");
  return {
    propose: stage.size > 0,
    status,
    gaps,
    pins: stage.size ? next : original,
    rollbacks,
    stage_paths: [...stage],
  };
}

export function expandRetainedGenerations(artifacts, pinPaths) {
  const retained = new Map();
  for (const artifact of artifacts) {
    if (pinPaths.has(artifact.public_artifact_path)) retained.set(artifact.id, "pin");
  }
  if (pinPaths.has(LAND_CATALOG_PATH)) retained.set("land-default", "catalog-binding");
  let grew = true;
  while (grew) {
    grew = false;
    const owned = new Set();
    for (const artifact of artifacts) {
      if (!retained.has(artifact.id)) continue;
      owned.add(commandKey(artifact.acquisition_command));
      owned.add(commandKey(artifact.builder_command));
    }
    for (const artifact of artifacts) {
      if (retained.has(artifact.id)) continue;
      if (owned.has(commandKey(artifact.acquisition_command)) || owned.has(commandKey(artifact.builder_command))) {
        retained.set(artifact.id, "shared-command");
        grew = true;
      }
    }
  }
  return retained;
}

function scheduledCommandKeys(artifacts, scheduledText) {
  const keys = new Set();
  if (scheduledText.includes("tools/refresh_linked_land_generation.mjs")) {
    for (const command of LAND_BUILDERS) keys.add(commandKey(["node", ...command]));
  }
  for (const artifact of artifacts) {
    for (const command of [artifact.acquisition_command, artifact.builder_command]) {
      const script = command?.[1];
      if (script && scheduledText.includes(script)) keys.add(commandKey(command));
    }
  }
  return keys;
}

function scheduledOwnerIds(scheduledText) {
  const ids = new Set();
  if (scheduledText.includes(PUBLISHED_SOURCE_OWNER)) {
    for (const id of PUBLISHED_SOURCE_ARTIFACT_IDS) ids.add(id);
  }
  if (scheduledText.includes(RETAINED_PIN_OWNER)) {
    for (const id of RETAINED_PIN_ARTIFACT_IDS) ids.add(id);
  }
  return ids;
}

/**
 * Compare every hosted retained generation with the commands the installed
 * warehouse schedules actually run. An id is scheduled when its acquisition
 * command is named by those schedules, when the procurement producer owns it,
 * or when a retained-pin owner command those schedules run names the id.
 */
export function classifyRetainedGenerations({ artifacts, pinPaths, scheduledText, producerIds = [] }) {
  const retained = expandRetainedGenerations(artifacts, pinPaths);
  const scheduled = scheduledCommandKeys(artifacts, scheduledText);
  const owners = scheduledOwnerIds(scheduledText);
  const produced = new Set(producerIds);
  const rows = [];
  for (const artifact of artifacts) {
    if (!retained.has(artifact.id)) continue;
    const key = commandKey(artifact.acquisition_command);
    const owned = produced.has(artifact.id) || scheduled.has(key) || owners.has(artifact.id);
    rows.push({
      id: artifact.id,
      path: artifact.public_artifact_path,
      cause: retained.get(artifact.id),
      cadence_hours: artifact.normal_refresh_cadence_hours,
      hard_maximum_age_hours: artifact.hard_maximum_age_hours,
      acquisition: (artifact.acquisition_command || []).slice(1).join(" "),
      owner: owned ? "scheduled" : "orphaned",
    });
  }
  rows.sort((left, right) => left.id.localeCompare(right.id));
  return rows;
}
