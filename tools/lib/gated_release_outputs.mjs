// Pinned releases that pull-request freshness gates re-derive from Git inputs.
// The warehouse data plane publishes each release and advances its pin. A
// hosted refresh must not move those inputs ahead of that publication.
//
// Pinned outputs are derived from the release-pin manifests (every dataset row
// those pins declare). Tracked first-class inputs that feed any of those
// outputs are deferred on the hosted rail: restore the prior bytes, record the
// finding, and leave pin advancement to the warehouse publisher.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PINNED_R2_COHORTS } from "../hydrate_r2_inputs.mjs";
import {
  DISTRICT_ACTIVITY_PIN_DATASET,
  LAND_LINKED_DATASETS,
  LOOKUP_TAIL_PIN,
  ORG_ENTITY_GEO_PIN,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_OWNER,
} from "./linked_release_generation.mjs";

export const GATED_OUTPUT_PIN_OWNER = "tools/refresh_gated_output_pins.mjs";
export const DEFER_GATED_PIN_INPUTS = "CITYSCROLL_DEFER_GATED_PIN_INPUTS";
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

/** Every dataset row declared by the hosted release-pin manifests. */
export function listPinnedReleaseDatasets(root = MODULE_ROOT) {
  const rows = [];
  const directory = join(root, "ops/first-class-refresh");
  for (const { id } of PINNED_R2_COHORTS) {
    const pin = `ops/first-class-refresh/${pinFilename(id)}`;
    const document = JSON.parse(readFileSync(join(directory, pinFilename(id)), "utf8"));
    for (const dataset of document.datasets || []) {
      if (!dataset?.dataset_id || !dataset?.files?.length) {
        throw new Error(`empty release dataset in ${pin}`);
      }
      rows.push(Object.freeze({
        dataset_id: dataset.dataset_id,
        release_id: dataset.release_id,
        pin,
        files: Object.freeze((dataset.files || []).map((file) => Object.freeze({
          path: file.path,
          sha256: file.sha256,
          bytes: file.bytes,
        }))),
      }));
    }
  }
  return Object.freeze(rows);
}

export function pinnedReleasePaths(root = MODULE_ROOT) {
  const paths = new Set();
  for (const row of listPinnedReleaseDatasets(root)) {
    for (const file of row.files) paths.add(file.path);
  }
  return paths;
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

function datasetIdsForOutputPath(path, datasets) {
  const ids = [];
  for (const row of datasets) {
    for (const file of row.files) {
      if (
        file.path === path
        || file.path.startsWith(path.endsWith("/") ? path : `${path}/`)
        || path.startsWith(file.path.endsWith("/") ? file.path : `${file.path}/`)
      ) {
        ids.push(row.dataset_id);
        break;
      }
    }
  }
  return ids;
}

/**
 * First-class Git inputs whose refresh would move a pinned release output.
 * Derived from pin manifests + the derived-JSON source graph + source contracts,
 * so a newly pinned output is covered without a hand list.
 */
export function deriveGatedPinInputs(root = MODULE_ROOT) {
  const datasets = listPinnedReleaseDatasets(root);
  const pinnedPaths = new Set();
  for (const row of datasets) {
    for (const file of row.files) pinnedPaths.add(file.path);
  }
  const contracts = JSON.parse(readFileSync(join(root, SOURCE_CONTRACTS_PATH), "utf8"));
  const byPath = new Map();
  for (const artifact of contracts.first_class_artifacts || []) {
    const path = artifact?.public_artifact_path;
    if (!path || !artifact?.id) continue;
    // The pinned output itself is not an input to defer; the warehouse publishes it.
    if (pinnedPaths.has(path)) continue;
    byPath.set(path, artifact.id);
  }
  const manifest = JSON.parse(readFileSync(join(root, DERIVED_JSON_MANIFEST), "utf8"));
  const feedsByArtifact = new Map();
  const pathByArtifact = new Map();
  for (const family of manifest.generated_families || []) {
    const touched = [];
    for (const output of family.output_paths || []) {
      if (!pathTouchesPinned(output, pinnedPaths)) continue;
      for (const datasetId of datasetIdsForOutputPath(output, datasets)) {
        if (!touched.includes(datasetId)) touched.push(datasetId);
      }
    }
    if (!touched.length) continue;
    for (const source of family.source_paths || []) {
      const artifactId = byPath.get(source);
      if (!artifactId) continue;
      pathByArtifact.set(artifactId, source);
      const feeds = feedsByArtifact.get(artifactId) || new Set();
      for (const datasetId of touched) feeds.add(datasetId);
      feedsByArtifact.set(artifactId, feeds);
    }
  }
  // Legislative matters rebuild from meeting outcomes outside the derived
  // manifest; keep that edge so the hosted rail still defers the input.
  if (byPath.has("site/data/meeting_outcomes_snapshot.json")) {
    const artifactId = byPath.get("site/data/meeting_outcomes_snapshot.json");
    pathByArtifact.set(artifactId, "site/data/meeting_outcomes_snapshot.json");
    const feeds = feedsByArtifact.get(artifactId) || new Set();
    feeds.add("legislative-matter-lookup");
    feedsByArtifact.set(artifactId, feeds);
  }
  const rows = [];
  for (const artifactId of [...feedsByArtifact.keys()].sort()) {
    const feeds = [...feedsByArtifact.get(artifactId)].sort();
    rows.push(Object.freeze({
      artifact_id: artifactId,
      path: pathByArtifact.get(artifactId),
      feeds: Object.freeze(feeds),
    }));
  }
  return Object.freeze(rows);
}

export const GATED_PIN_INPUTS = deriveGatedPinInputs(MODULE_ROOT);

/** dataset_id → tool that advances the pin on the warehouse / retained rail. */
export function namedHostedPinPublishers(root = MODULE_ROOT) {
  const publishers = new Map();
  for (const output of GATED_PIN_OUTPUTS) {
    publishers.set(output.dataset_id, GATED_OUTPUT_PIN_OWNER);
  }
  for (const row of RETAINED_PIN_DATASETS) {
    if (!publishers.has(row.dataset_id)) publishers.set(row.dataset_id, RETAINED_PIN_OWNER);
  }
  if (!publishers.has(DISTRICT_ACTIVITY_PIN_DATASET.dataset_id)) {
    publishers.set(DISTRICT_ACTIVITY_PIN_DATASET.dataset_id, RETAINED_PIN_OWNER);
  }
  for (const row of LAND_LINKED_DATASETS) {
    if (!publishers.has(row.dataset_id)) {
      publishers.set(row.dataset_id, "tools/refresh_linked_land_generation.mjs");
    }
  }
  // Every other pin row is published by the warehouse data-plane refresh, which
  // is the only rail allowed to advance a release pin from published bytes.
  for (const row of listPinnedReleaseDatasets(root)) {
    if (!publishers.has(row.dataset_id)) {
      publishers.set(row.dataset_id, "ops/first-class-refresh/run-warehouse-refresh.sh");
    }
  }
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
