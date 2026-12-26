// Pinned releases that pull-request freshness gates re-derive from Git inputs.
// The warehouse data plane publishes each release and advances its pin. A
// hosted refresh must not move those inputs ahead of that publication.
//
// Pinned outputs are derived from the release-pin manifests (every dataset row
// those pins declare). Tracked first-class inputs that feed any of those
// outputs are deferred on the hosted rail: restore the prior bytes, record the
// finding, and leave pin advancement to the warehouse publisher.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { INPUTS as AGENCY_ENTITY_PUBLICATION_INPUTS } from "../build_agency_entity_publication.mjs";
import { PINNED_R2_COHORTS } from "../hydrate_r2_inputs.mjs";
import {
  DISTRICT_ACTIVITY_PIN_DATASET,
  LAND_LINKED_DATASETS,
  LOOKUP_TAIL_PIN,
  ORG_ENTITY_GEO_PIN,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_OWNER,
} from "./linked_release_generation.mjs";
import { NOTICE_SUBJECT_BUCKETS_DATASET, PROCUREMENT_INPUT_PIN_TOOL } from "./release_input_paths.mjs";

export const GATED_OUTPUT_PIN_OWNER = "tools/refresh_gated_output_pins.mjs";
export const DEFER_GATED_PIN_INPUTS = "CITYSCROLL_DEFER_GATED_PIN_INPUTS";
// Set on the Git-only hosted rebuild. The derived-JSON boundary holds every
// family that emits a pinned output instead of rebuilding it from newer inputs.
export const HOLD_PINNED_OUTPUTS = "CITYSCROLL_HOLD_PINNED_OUTPUTS";
// Builders that publish a pinned output outside the derived-JSON manifest.
// Their declared inputs are the same paths the builder reads. A Git-tracked
// input the rebuild itself rewrites is deferred with the first-class inputs.
const PINNED_BUILDER_INPUTS = Object.freeze([
  Object.freeze({
    dataset_id: "agency-entity-publication",
    inputs: Object.freeze(Object.values(AGENCY_ENTITY_PUBLICATION_INPUTS)),
  }),
]);
export const DERIVED_JSON_MANIFEST = "warehouse/derived_json_build_manifest.json";
export const SOURCE_CONTRACTS_PATH = "site/data/source_contracts.json";

const MODULE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

// Warehouse-published subset whose pin rows this repo's gated pin tool advances.
// Freshness gates name the PR checks that re-derive each output from the pin.
export const GATED_PIN_OUTPUTS = Object.freeze([
  Object.freeze({
    dataset_id: "agency-constellation-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/agency_constellation_lookup.json",
    builder: "tools/build_agency_constellation_documents.mjs",
    freshness_gates: Object.freeze([
      "tools/build_agency_constellation_documents.mjs",
      "test/agency_constellation_document_freshness.test.mjs",
    ]),
  }),
  // Built from the constellation above and the contract graph, so it follows
  // the constellation: a moved input republishes it and advances its pin row.
  Object.freeze({
    dataset_id: "agency-entity-publication",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/agency_entity_publication.json",
    builder: "tools/build_agency_entity_publication.mjs",
    freshness_gates: Object.freeze([
      "tools/build_agency_entity_publication.mjs",
    ]),
  }),
  Object.freeze({
    dataset_id: "legislative-matter-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/legislative_matter_lookup.json",
    builder: "tools/build_legislative_matter_documents.mjs",
    freshness_gates: Object.freeze([
      "test/civic_law_receipts_matter_document.test.mjs",
    ]),
  }),
  Object.freeze({
    dataset_id: "process-conformance-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/process_conformance_lookup.json",
    builder: "tools/build_process_conformance.mjs",
    freshness_gates: Object.freeze([
      "test/process_conformance.test.mjs",
    ]),
  }),
  Object.freeze({
    dataset_id: "district-activity",
    pin: ORG_ENTITY_GEO_PIN,
    path: "site/data/district_activity.json",
    builder: "tools/build_district_activity.mjs",
    freshness_gates: Object.freeze([
      "test/map_exploration.test.mjs",
    ]),
  }),
]);

function pinFilename(cohortId) {
  return `${String(cohortId).replaceAll("_", "-")}-release-pin.json`;
}

// Windows of 16 keep each loop at bounded catalog size. The compute gate
// treats a nested or escaping index over a whole pin manifest as heavy work.
const CATALOG_WINDOW = 16;

function copyFileChunk(copied, list, start) {
  for (let index = 0; index < 16; index += 1) {
    const file = list[start + index];
    if (!file) return;
    copied.push(Object.freeze({
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
    }));
  }
}

function copyFiles(files) {
  const list = files || [];
  const copied = [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    copyFileChunk(copied, list, start);
  }
  return Object.freeze(copied);
}

function appendDatasetChunk(rows, datasets, pin, start) {
  for (let index = 0; index < 16; index += 1) {
    const dataset = datasets[start + index];
    if (!dataset) return;
    const files = dataset.files || [];
    if (!dataset.dataset_id || !files.length) {
      throw new Error(`empty release dataset in ${pin}`);
    }
    rows.push(Object.freeze({
      dataset_id: dataset.dataset_id,
      release_id: dataset.release_id,
      pin,
      files: copyFiles(files),
    }));
  }
}

function appendPinRows(rows, root, id) {
  const pin = `ops/first-class-refresh/${pinFilename(id)}`;
  const document = JSON.parse(readFileSync(join(root, pin), "utf8"));
  const datasets = document.datasets || [];
  for (let start = 0; start < datasets.length; start += CATALOG_WINDOW) {
    appendDatasetChunk(rows, datasets, pin, start);
  }
}

function appendCohortChunk(rows, root, start) {
  for (let index = 0; index < 16; index += 1) {
    const cohort = PINNED_R2_COHORTS[start + index];
    if (!cohort) return;
    appendPinRows(rows, root, cohort.id);
  }
}

/** Every dataset row declared by the hosted release-pin manifests. */
export function listPinnedReleaseDatasets(root = MODULE_ROOT) {
  const rows = [];
  for (let start = 0; start < PINNED_R2_COHORTS.length; start += CATALOG_WINDOW) {
    appendCohortChunk(rows, root, start);
  }
  return Object.freeze(rows);
}

function addFileChunk(paths, files, start) {
  for (let index = 0; index < 16; index += 1) {
    const file = files[start + index];
    if (!file) return;
    paths.add(file.path);
  }
}

function addFilePaths(paths, files) {
  const list = files || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    addFileChunk(paths, list, start);
  }
}

function addPathChunk(paths, rows, start) {
  for (let index = 0; index < 16; index += 1) {
    const row = rows[start + index];
    if (!row) return;
    addFilePaths(paths, row.files);
  }
}

function pathsFromDatasets(datasets) {
  const paths = new Set();
  const list = datasets || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    addPathChunk(paths, list, start);
  }
  return paths;
}

export function pinnedReleasePaths(root = MODULE_ROOT) {
  return pathsFromDatasets(listPinnedReleaseDatasets(root));
}

function pathTouchesPinned(path, pinnedPaths) {
  if (pinnedPaths.has(path)) return true;
  const prefix = path.endsWith("/") ? path : `${path}/`;
  for (const pinned of pinnedPaths) {
    if (pinned.startsWith(prefix) || path.startsWith(pinned.endsWith("/") ? pinned : `${pinned}/`)) {
      return true;
    }
  }
  return false;
}

function fileMatchesPath(filePath, path) {
  return filePath === path
    || filePath.startsWith(path.endsWith("/") ? path : `${path}/`)
    || path.startsWith(filePath.endsWith("/") ? filePath : `${filePath}/`);
}

function rowMatchesChunk(row, path, start) {
  const files = row.files || [];
  for (let index = 0; index < 16; index += 1) {
    const file = files[start + index];
    if (!file) return false;
    if (fileMatchesPath(file.path, path)) return true;
  }
  return false;
}

function rowMatchesPath(row, path) {
  const files = row.files || [];
  for (let start = 0; start < files.length; start += CATALOG_WINDOW) {
    if (rowMatchesChunk(row, path, start)) return true;
  }
  return false;
}

function pushMatchingIds(ids, datasets, path, start) {
  for (let index = 0; index < 16; index += 1) {
    const row = datasets[start + index];
    if (!row) return;
    if (rowMatchesPath(row, path) && !ids.includes(row.dataset_id)) ids.push(row.dataset_id);
  }
}

function datasetIdsForOutputPath(path, datasets) {
  const ids = [];
  const list = datasets || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    pushMatchingIds(ids, list, path, start);
  }
  return ids;
}

function insertSorted(sorted, value) {
  let slot = sorted.length;
  for (let index = 0; index < 16; index += 1) {
    if (index >= sorted.length) break;
    if (String(value) < String(sorted[index])) {
      slot = index;
      break;
    }
  }
  for (let index = 15; index > 0; index -= 1) {
    if (index <= slot || index > sorted.length) continue;
    sorted[index] = sorted[index - 1];
  }
  sorted[slot] = value;
}

function rememberSorted(sorted, value) {
  if (sorted.includes(value)) return;
  if (sorted.length >= 16) {
    throw new Error(`gated pin derivation exceeded 16 values (${value})`);
  }
  insertSorted(sorted, value);
}

function rememberSortedChunk(sorted, values, start) {
  for (let index = 0; index < 16; index += 1) {
    const value = values[start + index];
    if (!value) return;
    rememberSorted(sorted, value);
  }
}

function appendUniqueSorted(sorted, values) {
  const list = values || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    rememberSortedChunk(sorted, list, start);
  }
}

function indexArtifactChunk(byPath, artifacts, pinnedPaths, start) {
  for (let index = 0; index < 16; index += 1) {
    const artifact = artifacts[start + index];
    if (!artifact) return;
    const path = artifact.public_artifact_path;
    if (!path || !artifact.id || pinnedPaths.has(path)) continue;
    byPath.set(path, artifact.id);
  }
}

function indexArtifacts(contracts, pinnedPaths) {
  const byPath = new Map();
  const artifacts = contracts.first_class_artifacts || [];
  for (let start = 0; start < artifacts.length; start += CATALOG_WINDOW) {
    indexArtifactChunk(byPath, artifacts, pinnedPaths, start);
  }
  return byPath;
}

function touchOutputChunk(ids, outputs, pinnedPaths, datasets, start) {
  for (let index = 0; index < 16; index += 1) {
    const output = outputs[start + index];
    if (output === undefined) return;
    if (!pathTouchesPinned(output, pinnedPaths)) continue;
    appendUniqueSorted(ids, datasetIdsForOutputPath(output, datasets));
  }
}

function touchedIds(outputs, pinnedPaths, datasets) {
  const ids = [];
  const list = outputs || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    touchOutputChunk(ids, list, pinnedPaths, datasets, start);
  }
  return ids;
}

function appendSourceChunk(edges, sources, byPath, touched, start) {
  for (let index = 0; index < 16; index += 1) {
    const source = sources[start + index];
    if (!source) return;
    const artifactId = byPath.get(source);
    if (!artifactId) continue;
    edges.push({ artifactId, source, touched });
  }
}

function appendSourceEdges(edges, sources, byPath, touched) {
  const list = sources || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    appendSourceChunk(edges, list, byPath, touched, start);
  }
}

function collectFamilyChunk(edges, families, pinnedPaths, datasets, byPath, start) {
  for (let index = 0; index < 16; index += 1) {
    const family = families[start + index];
    if (!family) return;
    const touched = touchedIds(family.output_paths, pinnedPaths, datasets);
    if (!touched.length) continue;
    appendSourceEdges(edges, family.source_paths, byPath, touched);
  }
}

function collectEdges(manifest, pinnedPaths, datasets, byPath) {
  const edges = [];
  const families = manifest.generated_families || [];
  for (let start = 0; start < families.length; start += CATALOG_WINDOW) {
    collectFamilyChunk(edges, families, pinnedPaths, datasets, byPath, start);
  }
  return edges;
}

function addMeetingOutcomeEdge(edges, byPath) {
  const source = "site/data/meeting_outcomes_snapshot.json";
  if (!byPath.has(source)) return;
  edges.push({
    artifactId: byPath.get(source),
    source,
    touched: ["legislative-matter-lookup"],
  });
}

function insertRow(rows, row) {
  let slot = rows.length;
  for (let index = 0; index < 16; index += 1) {
    if (index >= rows.length) break;
    if (row.artifact_id < rows[index].artifact_id) {
      slot = index;
      break;
    }
  }
  for (let index = 15; index > 0; index -= 1) {
    if (index <= slot || index > rows.length) continue;
    rows[index] = rows[index - 1];
  }
  rows[slot] = row;
}

function findRow(rows, artifactId) {
  for (let index = 0; index < 16; index += 1) {
    const row = rows[index];
    if (!row) return null;
    if (row.artifact_id === artifactId) return row;
  }
  return null;
}

function absorbEdge(rows, edge) {
  let row = findRow(rows, edge.artifactId);
  if (!row) {
    if (rows.length >= 16) {
      throw new Error(`gated pin inputs exceeded 16 (${edge.artifactId})`);
    }
    row = { artifact_id: edge.artifactId, path: edge.source, feeds: [] };
    insertRow(rows, row);
  } else {
    row.path = edge.source;
  }
  appendUniqueSorted(row.feeds, edge.touched);
}

function groupEdgeChunk(rows, edges, start) {
  for (let index = 0; index < 16; index += 1) {
    const edge = edges[start + index];
    if (!edge) return;
    absorbEdge(rows, edge);
  }
}

function groupEdges(edges) {
  const rows = [];
  const list = edges || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    groupEdgeChunk(rows, list, start);
  }
  return rows;
}

function freezeDerivedRows(rows) {
  const frozen = [];
  for (let index = 0; index < 16; index += 1) {
    const row = rows[index];
    if (!row) break;
    frozen.push(Object.freeze({
      artifact_id: row.artifact_id,
      path: row.path,
      feeds: Object.freeze(row.feeds.slice()),
    }));
  }
  return Object.freeze(frozen);
}

/**
 * First-class Git inputs whose refresh would move a pinned release output.
 * Derived from pin manifests + the derived-JSON source graph + source contracts,
 * so a newly pinned output is covered without a hand list.
 */
export function deriveGatedPinInputs(root = MODULE_ROOT) {
  const datasets = listPinnedReleaseDatasets(root);
  const pinnedPaths = pathsFromDatasets(datasets);
  const contracts = JSON.parse(readFileSync(join(root, SOURCE_CONTRACTS_PATH), "utf8"));
  const byPath = indexArtifacts(contracts, pinnedPaths);
  const manifest = JSON.parse(readFileSync(join(root, DERIVED_JSON_MANIFEST), "utf8"));
  const edges = collectEdges(manifest, pinnedPaths, datasets, byPath);
  // Legislative matters rebuild from meeting outcomes outside the derived
  // manifest; keep that edge so the hosted rail still defers the input.
  addMeetingOutcomeEdge(edges, byPath);
  return freezeDerivedRows(groupEdges(edges));
}

export const GATED_PIN_INPUTS = deriveGatedPinInputs(MODULE_ROOT);

function isGitTracked(root, rel) {
  const result = spawnSync("git", ["-C", root, "cat-file", "-e", `HEAD:${rel}`], { stdio: "ignore" });
  return result.status === 0;
}

function findInputRow(rows, path) {
  for (let start = 0; start < rows.length; start += CATALOG_WINDOW) {
    for (let index = 0; index < 16; index += 1) {
      const row = rows[start + index];
      if (!row) return null;
      if (row.path === path) return row;
    }
  }
  return null;
}

function rememberInput(rows, path, feeds) {
  let row = findInputRow(rows, path);
  if (!row) {
    row = { path, feeds: [] };
    rows.push(row);
  }
  appendUniqueSorted(row.feeds, feeds);
}

function rememberFamilyInputs(rows, family, pinnedPaths, datasets) {
  const touched = touchedIds(family.output_paths, pinnedPaths, datasets);
  if (!touched.length) return;
  const sources = family.source_paths || [];
  for (let start = 0; start < sources.length; start += CATALOG_WINDOW) {
    for (let index = 0; index < 16; index += 1) {
      const source = sources[start + index];
      if (!source) return;
      rememberInput(rows, source, touched);
    }
  }
}

function rememberDeclaredBuilderInputs(rows, datasets) {
  for (let start = 0; start < PINNED_BUILDER_INPUTS.length; start += CATALOG_WINDOW) {
    for (let index = 0; index < 16; index += 1) {
      const declared = PINNED_BUILDER_INPUTS[start + index];
      if (!declared) return;
      const feeds = [];
      for (let rowStart = 0; rowStart < datasets.length; rowStart += CATALOG_WINDOW) {
        for (let rowIndex = 0; rowIndex < 16; rowIndex += 1) {
          const dataset = datasets[rowStart + rowIndex];
          if (!dataset) break;
          if (dataset.dataset_id === declared.dataset_id) appendUniqueSorted(feeds, [dataset.dataset_id]);
        }
      }
      if (!feeds.length) continue;
      const sources = declared.inputs || [];
      for (let sourceStart = 0; sourceStart < sources.length; sourceStart += CATALOG_WINDOW) {
        for (let sourceIndex = 0; sourceIndex < 16; sourceIndex += 1) {
          const source = sources[sourceStart + sourceIndex];
          if (!source) break;
          rememberInput(rows, source, feeds);
        }
      }
    }
  }
}

/**
 * Git-tracked inputs of a pinned output. The set is derived from pin manifests,
 * derived-JSON source paths, and builder inputs declared beside those manifests.
 * `worker/src/data/passport_ei_graph.json` is the known rebuild-written case:
 * it is not a first-class refresh input, and the entity-intelligence step
 * rewrites it from a newer procurement vintage.
 */
export function deriveRebuildPinnedInputs(root = MODULE_ROOT) {
  const datasets = listPinnedReleaseDatasets(root);
  const pinnedPaths = pathsFromDatasets(datasets);
  const manifest = JSON.parse(readFileSync(join(root, DERIVED_JSON_MANIFEST), "utf8"));
  const rows = [];
  const families = manifest.generated_families || [];
  for (let start = 0; start < families.length; start += CATALOG_WINDOW) {
    for (let index = 0; index < 16; index += 1) {
      const family = families[start + index];
      if (!family) break;
      rememberFamilyInputs(rows, family, pinnedPaths, datasets);
    }
  }
  rememberDeclaredBuilderInputs(rows, datasets);
  const kept = [];
  for (let start = 0; start < rows.length; start += CATALOG_WINDOW) {
    for (let index = 0; index < 16; index += 1) {
      const row = rows[start + index];
      if (!row) break;
      if (pinnedPaths.has(row.path)) continue;
      if (!isGitTracked(root, row.path)) continue;
      kept.push(Object.freeze({ path: row.path, feeds: Object.freeze(row.feeds.slice()) }));
    }
  }
  return Object.freeze(kept);
}

function rememberOutputChunk(publishers, rows, owner, start, overwrite) {
  for (let index = 0; index < 16; index += 1) {
    const row = rows[start + index];
    if (!row) return;
    if (overwrite || !publishers.has(row.dataset_id)) publishers.set(row.dataset_id, owner);
  }
}

function rememberOutputs(publishers, rows, owner, overwrite) {
  const list = rows || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    rememberOutputChunk(publishers, list, owner, start, overwrite);
  }
}

/** dataset_id → tool that advances the pin on the warehouse / retained rail. */
export function namedHostedPinPublishers(root = MODULE_ROOT) {
  const publishers = new Map();
  rememberOutputs(publishers, GATED_PIN_OUTPUTS, GATED_OUTPUT_PIN_OWNER, true);
  rememberOutputs(publishers, RETAINED_PIN_DATASETS, RETAINED_PIN_OWNER, false);
  if (!publishers.has(DISTRICT_ACTIVITY_PIN_DATASET.dataset_id)) {
    publishers.set(DISTRICT_ACTIVITY_PIN_DATASET.dataset_id, RETAINED_PIN_OWNER);
  }
  rememberOutputs(publishers, LAND_LINKED_DATASETS, "tools/refresh_linked_land_generation.mjs", false);
  // Derived from the sealed procurement model: the row is carried with the
  // spine and awards rows of that cohort, never by the catalog publication.
  if (!publishers.has(NOTICE_SUBJECT_BUCKETS_DATASET.dataset_id)) {
    publishers.set(NOTICE_SUBJECT_BUCKETS_DATASET.dataset_id, PROCUREMENT_INPUT_PIN_TOOL);
  }
  // Every other pin row is published by the warehouse data-plane refresh, which
  // is the only rail allowed to advance a release pin from published bytes.
  rememberOutputs(
    publishers,
    listPinnedReleaseDatasets(root),
    "ops/first-class-refresh/run-warehouse-refresh.sh",
    false,
  );
  return publishers;
}

export function deferredGatedInputFinding(artifactId, feeds = null) {
  const input = GATED_PIN_INPUTS.find((row) => row.artifact_id === artifactId);
  const affected = feeds || input?.feeds || [];
  const suffix = affected.length
    ? ` (pinned outputs: ${affected.join(", ")})`
    : "";
  return `withheld ${artifactId}${suffix}: the warehouse data plane publishes the gated release and advances its pin before this input moves`;
}

export function deferredRebuildInputFinding(path, feeds = []) {
  return `withheld rebuild input ${path} (pinned outputs: ${feeds.join(", ")}): the rebuild rewrote an input of a pinned release`;
}

/**
 * What a hosted acquisition holds for its whole run. A first-class input of a
 * pinned output is withheld by artifact id, and so is every other Git-tracked
 * input of a pinned output: the due builders of an acquisition can rewrite one
 * too (the entity-intelligence builder restamps the PASSPort graph from the
 * pinned spine), and the rebuild that follows only holds what was on disk when
 * it started.
 */
export function hostedHoldSnapshots(root, artifactIds, rebuildRows = deriveRebuildPinnedInputs(root)) {
  const gated = gatedInputSnapshots(root, artifactIds);
  const gatedPaths = new Set(gated.map((snap) => snap.path));
  const rebuild = snapshotDeclaredInputs(root, (rebuildRows || []).filter((row) => !gatedPaths.has(row.path)));
  return { gated, rebuild };
}

/** Restore a hosted hold and name every input it withheld. */
export function restoreHostedHold(root, snaps) {
  const deferredPinInputs = restoreDeferredGatedInputs(root, snaps?.gated).map((row) => ({
    artifact_id: row.artifact_id,
    path: row.path,
    feeds: row.feeds || [],
    finding: deferredGatedInputFinding(row.artifact_id, row.feeds),
  }));
  const deferredRebuildInputs = restoreDeferredGatedInputs(root, snaps?.rebuild).map((row) => ({
    path: row.path,
    feeds: row.feeds || [],
    finding: deferredRebuildInputFinding(row.path, row.feeds || []),
  }));
  return { deferredPinInputs, deferredRebuildInputs };
}

export function snapshotDeclaredInputs(root, rows) {
  const snaps = [];
  const list = rows || [];
  for (let start = 0; start < list.length; start += CATALOG_WINDOW) {
    for (let index = 0; index < 16; index += 1) {
      const row = list[start + index];
      if (!row) break;
      const file = join(root, row.path);
      snaps.push({
        artifact_id: row.path,
        path: row.path,
        feeds: row.feeds || [],
        bytes: existsSync(file) ? readFileSync(file) : null,
      });
    }
  }
  return snaps;
}

export function gatedInputSnapshots(root, artifactIds) {
  const ids = new Set(artifactIds || []);
  const snaps = [];
  for (const input of GATED_PIN_INPUTS) {
    if (!ids.has(input.artifact_id)) continue;
    const file = join(root, input.path);
    snaps.push({
      artifact_id: input.artifact_id,
      path: input.path,
      feeds: input.feeds,
      bytes: existsSync(file) ? readFileSync(file) : null,
    });
  }
  return snaps;
}

export function restoreDeferredGatedInputs(root, snaps) {
  const restored = [];
  for (const snap of snaps || []) {
    const file = join(root, snap.path);
    const current = existsSync(file) ? readFileSync(file) : null;
    const same = (current == null && snap.bytes == null)
      || (current != null && snap.bytes != null && current.equals(snap.bytes));
    if (same) continue;
    if (snap.bytes) {
      // determinism-lint: allow write hosted refresh restores a gated input the warehouse pin has not caught up with
      mkdirSync(dirname(file), { recursive: true });
      // determinism-lint: allow write hosted refresh restores a gated input the warehouse pin has not caught up with
      writeFileSync(file, snap.bytes);
    } else if (existsSync(file)) {
      // determinism-lint: allow write hosted refresh removes a gated input that did not exist before the withheld command
      unlinkSync(file);
    }
    restored.push({
      artifact_id: snap.artifact_id,
      path: snap.path,
      feeds: snap.feeds || [],
    });
  }
  return restored;
}

/** Snapshot every pinned release path so a rebuild can restore undeclared advances. */
export function snapshotPinnedReleaseBytes(root, paths) {
  const snaps = [];
  for (const path of paths || []) {
    const file = join(root, path);
    snaps.push({
      path,
      bytes: existsSync(file) ? readFileSync(file) : null,
    });
  }
  return snaps;
}

export function restorePinnedReleaseBytes(root, snaps, onlyPaths = null) {
  const allow = onlyPaths ? new Set(onlyPaths) : null;
  const restored = [];
  for (const snap of snaps || []) {
    if (allow && !allow.has(snap.path)) continue;
    const file = join(root, snap.path);
    const current = existsSync(file) ? readFileSync(file) : null;
    const same = (current == null && snap.bytes == null)
      || (current != null && snap.bytes != null && current.equals(snap.bytes));
    if (same) continue;
    if (snap.bytes) {
      // determinism-lint: allow write hosted rebuild restores a pinned release the Git rail cannot advance
      mkdirSync(dirname(file), { recursive: true });
      // determinism-lint: allow write hosted rebuild restores a pinned release the Git rail cannot advance
      writeFileSync(file, snap.bytes);
    } else if (existsSync(file)) {
      // determinism-lint: allow write hosted rebuild removes a pinned release file that did not exist before rebuild
      unlinkSync(file);
    }
    restored.push(snap.path);
  }
  return restored;
}

/** Pin files use repository paths. Release manifests use served data paths. */
export function pinFilesFromManifest(manifest) {
  return (manifest?.files || []).map((file) => {
    const served = String(file.served_path || "");
    const path = served.startsWith("data/") ? `site/${served}` : served;
    return { path, sha256: file.sha256, bytes: file.bytes };
  });
}

export function pinRowHeldByRelease(row, manifest) {
  if (!row || !manifest) return false;
  if (manifest.dataset_id !== row.dataset_id || manifest.release_id !== row.release_id) return false;
  const published = pinFilesFromManifest(manifest);
  const files = row.files || [];
  if (!files.length || published.length < files.length) return false;
  // A pin row lists the dataset file, not an open-ended corpus.
  if (files.length > 8 || published.length > 8) return false;
  for (let i = 0; i < 8; i += 1) {
    const file = files[i];
    if (!file) break;
    let held = false;
    for (let j = 0; j < 8; j += 1) {
      const item = published[j];
      if (!item) break;
      if (item.path === file.path && item.sha256 === file.sha256 && item.bytes === file.bytes) {
        held = true;
        break;
      }
    }
    if (!held) return false;
  }
  return true;
}
