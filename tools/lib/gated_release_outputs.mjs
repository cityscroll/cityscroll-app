// Pinned releases that pull-request freshness gates re-derive from Git inputs.
// The warehouse data plane publishes each release and advances its pin. A
// hosted refresh must not move those inputs ahead of that publication.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LOOKUP_TAIL_PIN, ORG_ENTITY_GEO_PIN } from "./linked_release_generation.mjs";

export const GATED_OUTPUT_PIN_OWNER = "tools/refresh_gated_output_pins.mjs";
export const DEFER_GATED_PIN_INPUTS = "CITYSCROLL_DEFER_GATED_PIN_INPUTS";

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

// Tracked inputs whose refresh changes one of the outputs above. The hosted
// rail keeps the previous bytes and names the finding. The warehouse rail
// refreshes them, rebuilds the outputs, publishes, and advances the pins.
export const GATED_PIN_INPUTS = Object.freeze([
  Object.freeze({
    artifact_id: "meetings-domain",
    path: "site/data/meetings_domain_observations.json",
    feeds: Object.freeze(["process-conformance-lookup", "district-activity"]),
  }),
  Object.freeze({
    artifact_id: "meeting-outcomes",
    path: "site/data/meeting_outcomes_snapshot.json",
    feeds: Object.freeze(["legislative-matter-lookup"]),
  }),
  Object.freeze({
    artifact_id: "contracts-open",
    path: "site/data/money_default_open.json",
    feeds: Object.freeze(["agency-constellation-lookup"]),
  }),
  Object.freeze({
    artifact_id: "contracts-open-population",
    path: "site/data/money_open_solicitations.json",
    feeds: Object.freeze(["agency-constellation-lookup"]),
  }),
  Object.freeze({
    artifact_id: "contracts-procurement-rows",
    path: "site/data/procurement_browse_rows.json",
    feeds: Object.freeze(["agency-constellation-lookup"]),
  }),
]);

export function deferredGatedInputFinding(artifactId) {
  return `withheld ${artifactId}: the warehouse data plane publishes the gated release and advances its pin before this input moves`;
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
    restored.push(snap.artifact_id);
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
