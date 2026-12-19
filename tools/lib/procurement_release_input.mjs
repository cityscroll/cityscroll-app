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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { canonicalJson } from "../../worker/src/lib/data_plane_manifest.mjs";
import { expandDatasetFiles, hashDatasetFiles } from "./data_release_files.mjs";
import { resolveGroupDefinition } from "./data_release_group.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
  fingerprintFromSourceCohort,
  sourceCohortFromBytes,
} from "./procurement_index_coherence.mjs";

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
 * Classify the hydrated-input receipt without treating a stale digest as
 * "not hydrated". `absent` is an unhydrated checkout. `stale` and `invalid`
 * fail closed.
 */
export function inspectHydratedInput(rootDir) {
  const file = path.join(rootDir, INPUT_RECEIPT_PATH);
  if (!existsSync(file)) return { state: "absent", receipt: null, message: null };
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "invalid", receipt: null, message: "procurement input receipt is not JSON" };
  }
  if (receipt?.schema !== INPUT_RECEIPT_SCHEMA || receipt.status !== "hydrated") {
    return { state: "absent", receipt: null, message: null };
  }
  const actual = treeInputDigest(rootDir);
  if (actual !== receipt.input_digest) {
    return {
      state: "stale",
      receipt,
      actualDigest: actual,
      message: `the procurement input receipt names group ${receipt.group_id}, but the files under site/data no longer match its digest; re-run tools/hydrate_procurement_release.mjs or remove ${INPUT_RECEIPT_PATH}`,
    };
  }
  return { state: "hydrated", receipt, actualDigest: actual, message: null };
}

/**
 * The hydrated input receipt for `rootDir`, or null when this tree was not
 * hydrated. A receipt whose digest disagrees with the files on disk is an
 * error, never silently ignored: the tree is neither the committed input nor
 * the group it claims.
 */
/**
 * The hydrated receipt must name the bytes the publication will check.
 * A post-hydration realignment of a group member (NYCHA award links joined
 * to the snapshot in this tree) changes those bytes. Reseal the digest so
 * the receipt describes the tree, and keep the group id.
 * Returns true when the digest was rewritten.
 */
export function resealHydratedInputDigest(rootDir, { reason = null } = {}) {
  const file = path.join(rootDir, INPUT_RECEIPT_PATH);
  if (!existsSync(file)) return false;
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
  if (receipt?.schema !== INPUT_RECEIPT_SCHEMA || receipt.status !== "hydrated") return false;
  const actual = treeInputDigest(rootDir);
  if (actual === receipt.input_digest && !reason) return false;
  if (actual === receipt.input_digest) return false;
  receipt.input_digest = actual;
  if (reason) receipt.post_hydration_realignment = reason;
  // determinism-lint: allow write hosted realignment reseals the digest of the group it just joined
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
  return true;
}

/**
 * Whether committed artifacts derived from the hydrated group can be
 * reproduced by a reader that rebuilds the model from this checkout's own
 * spine, awards, and MTA inputs, which is what continuous integration does.
 *
 * A hydrated group is trusted as one sealed cohort, so the coherence check
 * deliberately does not compare it with the checkout. That is right for a
 * build that only serves the group. It is wrong for a refresh that commits
 * read models derived from it: when the activated group was produced from a
 * later input vintage than the releases this checkout pins, every committed
 * artifact derived from the group disagrees with the model CI reconstructs.
 * An unhydrated checkout is reproducible by definition.
 */
const SOURCE_INPUT_PATHS = [SPINE_SOURCE_PATH, AWARDS_SOURCE_PATH, MTA_SOURCE_PATH];

/** The source cohort a checkout's pinned procurement inputs describe. */
export function checkoutProcurementSourceCohort(rootDir) {
  const missing = SOURCE_INPUT_PATHS.filter((relative) => !existsSync(path.join(rootDir, relative)));
  if (missing.length) return { cohort: null, missing };
  const [spineBytes, awardsBytes, mtaBytes] = SOURCE_INPUT_PATHS.map((relative) => readFileSync(path.join(rootDir, relative)));
  return { cohort: sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes }), missing: [] };
}

/** Compare a model's sealed source cohort with the checkout's pinned inputs. */
export function sealedCohortMatchesCheckout(sealed, checkout) {
  if (!fingerprintFromSourceCohort(sealed)) {
    return { reproducible: false, mismatched: [], reason: "the procurement model has no sealed source cohort" };
  }
  if (!checkout) {
    return { reproducible: false, mismatched: [], reason: "checkout procurement inputs are unavailable" };
  }
  const mismatched = [];
  for (let index = 0; index < checkout.sources.length; index += 1) {
    const mine = checkout.sources[index];
    const theirs = sealed.sources[index];
    if (mine.sha256 !== theirs.sha256) {
      mismatched.push({ role: mine.role, path: mine.path, group_sha256: theirs.sha256, checkout_sha256: mine.sha256 });
    }
  }
  return { reproducible: mismatched.length === 0, mismatched };
}

export function hydratedGroupReproducibility(rootDir, { hydration = inspectHydratedInput(rootDir) } = {}) {
  if (hydration.state === "absent") return { state: "not_hydrated", reproducible: true, group_id: null, mismatched: [] };
  const groupId = hydration.receipt?.group_id || null;
  if (hydration.state !== "hydrated") {
    return { state: hydration.state, reproducible: false, group_id: groupId, mismatched: [], reason: hydration.message };
  }
  let sealed = null;
  try {
    sealed = JSON.parse(readFileSync(path.join(rootDir, READ_MODEL_PATH), "utf8")).source_cohort || null;
  } catch {
    sealed = null;
  }
  if (!fingerprintFromSourceCohort(sealed)) {
    return { state: "hydrated", reproducible: false, group_id: groupId, mismatched: [], reason: "the hydrated procurement model has no sealed source cohort" };
  }
  const { cohort: checkout, missing } = checkoutProcurementSourceCohort(rootDir);
  if (missing.length) {
    return { state: "hydrated", reproducible: false, group_id: groupId, mismatched: [], reason: `checkout is missing procurement inputs: ${missing.join(", ")}` };
  }
  const comparison = sealedCohortMatchesCheckout(sealed, checkout);
  return {
    state: "hydrated",
    reproducible: comparison.reproducible,
    group_id: groupId,
    mismatched: comparison.mismatched,
    ...(comparison.reason ? { reason: comparison.reason } : {}),
  };
}

export function describeGroupReproducibility(result) {
  if (!result || result.reproducible) return [];
  const lines = [
    `procurement release group ${result.group_id || "(unknown)"} cannot be reproduced from this checkout's pinned inputs; ` +
      "read models derived from it would fail the checks that rebuild the model from those inputs",
  ];
  if (result.reason) lines.push(result.reason);
  for (const row of result.mismatched || []) {
    lines.push(`${row.role} input ${row.path}: group sealed ${row.group_sha256}, checkout holds ${row.checkout_sha256}`);
  }
  return lines;
}

export function readHydratedInput(rootDir) {
  const inspected = inspectHydratedInput(rootDir);
  if (inspected.state === "stale" || inspected.state === "invalid") {
    throw new Error(inspected.message);
  }
  return inspected.state === "hydrated" ? inspected.receipt : null;
}

/**
 * The group a hydrated tree must be. `head` means the activation pointer,
 * which the receipt already resolved to a concrete group. Any other pin is
 * the group id the tree has to match.
 */
export function expectedHydratedGroupId(actualGroupId) {
  const pinned = String(process.env.CITYSCROLL_PROCUREMENT_GROUP_ID || "").trim();
  if (!pinned || pinned === "head") return actualGroupId ?? null;
  return pinned;
}

/**
 * The sealed source cohort of the procurement model in `rootDir`, verified
 * against its own digest and coherence receipt. This does not read the input
 * files on disk: another cohort's builders may have advanced them after this
 * model was sealed, and its cohort still describes the group the model made.
 */
export function sealedProcurementSourceCohort(rootDir) {
  const manifest = JSON.parse(readFileSync(path.join(rootDir, READ_MODEL_PATH), "utf8"));
  const sealed = fingerprintFromSourceCohort(manifest.source_cohort);
  if (!sealed) {
    throw new Error("procurement group is missing a sealed spine, awards, and MTA source cohort; refusing to stage");
  }
  if (manifest.source_cohort.source_model_fingerprint !== sealed) {
    throw new Error("procurement source cohort fingerprint does not recompute from its sealed digests; refusing to stage");
  }
  if (manifest.coherence_receipt?.source_model_fingerprint !== sealed) {
    throw new Error("procurement coherence receipt does not match the sealed source cohort; refusing to stage");
  }
  return manifest.source_cohort;
}

/**
 * Refuse to stage a procurement group unless the model seals the spine, awards,
 * and MTA digests and those files are still the bytes that were sealed.
 */
export function assertProcurementSourceCohort(rootDir) {
  const manifest = { source_cohort: sealedProcurementSourceCohort(rootDir) };
  const sealed = manifest.source_cohort.source_model_fingerprint;
  const paths = [SPINE_SOURCE_PATH, AWARDS_SOURCE_PATH, MTA_SOURCE_PATH];
  const missing = paths.filter((relative) => !existsSync(path.join(rootDir, relative)));
  if (missing.length) {
    const named = manifest.source_cohort.sources.map((source) => `${source.role}:${source.sha256}`).join(", ");
    throw new Error(`procurement source cohort seals ${named}, but ${missing.join(", ")} is not in this tree; refusing to stage without those bytes`);
  }
  const actual = sourceCohortFromBytes({
    spineBytes: readFileSync(path.join(rootDir, SPINE_SOURCE_PATH)),
    awardsBytes: readFileSync(path.join(rootDir, AWARDS_SOURCE_PATH)),
    mtaBytes: readFileSync(path.join(rootDir, MTA_SOURCE_PATH)),
  });
  if (fingerprintFromSourceCohort(actual) !== sealed) {
    throw new Error("procurement source files in this tree do not match the sealed source cohort; refusing to stage");
  }
  return manifest.source_cohort;
}
