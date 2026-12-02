/**
 * The input receipt a build leaves when it hydrates a procurement release
 * group, and the check that a tree still matches it.
 *
 * The derived steps that follow hydration trust the receipt only as far as the
 * files on disk agree with it: the digest below is recomputed from the tree
 * every time, so a receipt left behind by an earlier run can never stand in for
 * a tree that has since changed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { canonicalJson } from "../../worker/src/lib/data_plane_manifest.mjs";
import { expandDatasetFiles, hashDatasetFiles } from "./data_release_files.mjs";
import { resolveGroupDefinition } from "./data_release_group.mjs";

export const INPUT_RECEIPT_SCHEMA = "cityscroll.procurement_release_input_receipt.v1";
export const INPUT_RECEIPT_PATH = ".artifacts/procurement-release-input-receipt.json";
export const R2_REGISTRY_PATH = "ops/first-class-refresh/r2-data-plane-datasets.json";
export const GROUP_NAME = "procurement";

/** One digest over the hydrated files: path (relative to `data/`), digest and length, sorted. */
export function inputDigest(files) {
  return createHash("sha256").update(canonicalJson(files
    .map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes }))
    .sort((a, b) => a.path.localeCompare(b.path)))).digest("hex");
}

/** The same digest, recomputed from what is on disk under the group's registered paths. */
export function treeInputDigest(rootDir, { registry = null } = {}) {
  const loaded = registry || JSON.parse(readFileSync(path.join(rootDir, R2_REGISTRY_PATH), "utf8"));
  const definition = resolveGroupDefinition(loaded, GROUP_NAME);
  const files = [];
  for (const member of definition.members) {
    for (const file of hashDatasetFiles(expandDatasetFiles(rootDir, member.paths))) {
      files.push({ path: file.servedPath.slice("data/".length), sha256: file.sha256, bytes: file.bytes.byteLength });
    }
  }
  return inputDigest(files);
}

/**
 * The hydrated input receipt for `rootDir`, or null when this tree was not
 * hydrated. A receipt whose digest disagrees with the files on disk is an
 * error, never silently ignored: the tree is neither the committed input nor
 * the group it claims.
 */
export function readHydratedInput(rootDir) {
  const file = path.join(rootDir, INPUT_RECEIPT_PATH);
  if (!existsSync(file)) return null;
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (receipt?.schema !== INPUT_RECEIPT_SCHEMA || receipt.status !== "hydrated") return null;
  const actual = treeInputDigest(rootDir);
  if (actual !== receipt.input_digest) {
    throw new Error(`the procurement input receipt names group ${receipt.group_id}, but the files under site/data no longer match its digest; re-run tools/hydrate_procurement_release.mjs or remove ${INPUT_RECEIPT_PATH}`);
  }
  return receipt;
}
