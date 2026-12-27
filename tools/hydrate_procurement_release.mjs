#!/usr/bin/env node
/**
 * Hydrate the procurement release group an app build reads.
 *
 * At build start the app artifact resolves, or is handed, ONE immutable group
 * id, copies that group's registered files into the build's disposable input
 * tree, proves every byte, and only then lets the existing derived steps run.
 * The build never asks a publisher for procurement data: the group was staged
 * and activated by the warehouse publisher, and this reads what it published.
 *
 *   --group-id <id|head>    a promoted group id (the named, already-materialized
 *                           release), or `head` to resolve the mutable head once.
 *   --origin <url>          read through the public group routes (default).
 *   --store-dir <dir>       read a content-addressed store on disk (a fixture CAS
 *                           or a mirror), through the same route handler the
 *                           Worker runs, so both sources see the same group.
 *   --source-dir <dir>      the build's input tree (default: this checkout).
 *   --disposable-tree       acknowledge that the registered paths in
 *                           <source-dir>/site/data are replaced in place. The
 *                           tracked copies there are the fallback; do not run
 *                           this against a working tree you mean to commit.
 *   --receipt-out <file>    where to write the input receipt.
 *   --consumer-receipts-dir <dir>
 *                           also store a completed hydration as the installed
 *                           App hydration receipt in <dir>. Without it,
 *                           CITYSCROLL_DATA_STATE_DIR names
 *                           <state dir>/consumer-receipts; with neither, or in
 *                           CI, nothing more is written. The stored receipt
 *                           names the public procurement release the hydrated
 *                           group was delivered with, read once from the same
 *                           origin or store after hydration and bound to it by
 *                           member observation instants.
 *
 * Exit status: 0 hydrated; 3 a DATA condition (the group is not promoted, is
 * expired against its source policy, is an incompatible schema, or is
 * unreadable), written to the receipt as `data_condition`; 4 hydrated, but the
 * installed receipt could not be bound to the public procurement release (the
 * head moved to a later handover, or the hydrated group is not the current
 * one), so no installed receipt was stored; 2 any other error. A data
 * condition is never repaired by acquiring from a publisher.
 */
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import {
  PROCUREMENT_GROUP_HISTORY_PATH,
  PROCUREMENT_GROUP_HISTORY_SCHEMA,
  PROCUREMENT_GROUP_ORIGIN,
  PROCUREMENT_MANIFEST_MEMBER_PATH,
  ProcurementGroupError,
  SUPPORTED_GROUP_SCHEMA_MAJORS,
  createHttpGroupTransport,
  resolveGroupCandidates,
} from "../site/procurement_release_reader.mjs";
import { PUBLIC_GROUP_ID_RE } from "../worker/src/lib/data_plane_manifest.mjs";
import { readSourcePolicy, resolveGroupDefinition, validateMemberInputs } from "./lib/data_release_group.mjs";
import {
  GROUP_NAME,
  INPUT_RECEIPT_PATH,
  INPUT_RECEIPT_SCHEMA,
  R2_REGISTRY_PATH,
  checkoutProcurementSourceCohort,
  describeGroupReproducibility,
  inputDigest,
  sealedCohortMatchesCheckout,
} from "./lib/procurement_release_input.mjs";
import {
  appHydrationReceiptWanted,
  resolvePublicProcurementHead,
  storeAppHydrationReceipt,
} from "./lib/consumer_receipts.mjs";

export { INPUT_RECEIPT_SCHEMA };
export const DEFAULT_REGISTRY = R2_REGISTRY_PATH;
export const DEFAULT_RECEIPT = INPUT_RECEIPT_PATH;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A condition of the data, not of the code: reported distinctly and never repaired by re-acquiring. */
export class DataConditionError extends Error {
  constructor(condition, message, details = {}) {
    super(message);
    this.name = "DataConditionError";
    this.condition = condition;
    this.details = details;
  }
}

const CONDITION_BY_CODE = {
  stale_group: "expired",
  incompatible_schema: "incompatible_schema",
  member_missing: "incomplete_group",
  member_unavailable: "unreadable",
  descriptor_unavailable: "unreadable",
  hash_mismatch: "corrupt",
  group_mismatch: "corrupt",
  manifest_invalid: "corrupt",
  no_eligible_group: "unavailable",
};

/** A bucket-shaped view of a content-addressed store directory, for the in-process route handler. */
export function localStoreBucket(storeDir) {
  const root = path.resolve(storeDir);
  const resolveKey = (key) => {
    const target = path.resolve(root, key);
    if (!target.startsWith(root + path.sep)) throw new Error(`store key escapes root: ${key}`);
    return target;
  };
  return {
    async get(key) {
      const target = resolveKey(key);
      if (!existsSync(target) || !statSync(target).isFile()) return null;
      const bytes = readFileSync(target);
      return {
        body: bytes,
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
        async json() { return JSON.parse(bytes.toString("utf8")); },
      };
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const slash = prefix.lastIndexOf("/");
      const dir = resolveKey(slash >= 0 ? prefix.slice(0, slash) : ".");
      const stem = slash >= 0 ? prefix.slice(slash + 1) : prefix;
      if (!existsSync(dir)) return { objects: [] };
      const names = readdirSync(dir).filter((name) => name.startsWith(stem)).sort().slice(0, limit);
      return { objects: names.map((name) => ({ key: `${prefix.slice(0, slash + 1)}${name}` })) };
    },
  };
}

/** A transport that answers group reads from a local store with the Worker's own route handler. */
export function createStoreTransport(storeDir, { channel = "production" } = {}) {
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: localStoreBucket(storeDir),
  };
  return (requestPath) => handleDataPlaneRequest(new Request(new URL(requestPath, PROCUREMENT_GROUP_ORIGIN)), env);
}

function countingTransport(inner) {
  const counter = { requests: 0 };
  const transport = (requestPath, options) => {
    counter.requests += 1;
    return inner(requestPath, options);
  };
  return { transport, counter };
}

function removeRegisteredPath(sourceDir, registered) {
  rmSync(path.resolve(sourceDir, registered), { recursive: true, force: true });
}

/** Is `site/data/<memberPath>` one of the paths the registry declares for its dataset? */
function isRegisteredFile(memberPath, registeredPaths) {
  const served = `site/data/${memberPath}`;
  return registeredPaths.some((registered) => served === registered || served.startsWith(`${registered}/`));
}

function appCommitOf(sourceDir, explicit) {
  if (explicit) return explicit;
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: sourceDir, encoding: "utf8" });
  const sha = result.status === 0 ? result.stdout.trim() : "";
  return /^[a-f0-9]{40}$/.test(sha) ? sha : null;
}

/**
 * Hydrate one group into `sourceDir`. Resolves the head once when `groupId` is
 * `head`; otherwise reads exactly the named group. Never falls back to another
 * group: an ineligible group is a data condition for the caller to see.
 */
function parseJsonResponse(response, what) {
  return response.json().catch(() => {
    throw new ProcurementGroupError("descriptor_unavailable", `${what} is not valid JSON`);
  });
}

async function promotedGroupIds(transport) {
  const response = await transport(PROCUREMENT_GROUP_HISTORY_PATH, { immutable: false });
  if (!response?.ok) throw new Error(`answered ${response?.status ?? "no-status"}`);
  const history = await parseJsonResponse(response, "procurement group history");
  if (history?.schema !== PROCUREMENT_GROUP_HISTORY_SCHEMA || !Array.isArray(history.group_ids)) {
    throw new Error("is not a valid procurement group history");
  }
  return [...new Set(history.group_ids
    .map((id) => String(id || ""))
    .filter((id) => PUBLIC_GROUP_ID_RE.test(id)))]
    .sort((left, right) => right.localeCompare(left));
}

/**
 * Hydrate one group into `sourceDir`. Resolves the head once when `groupId` is
 * `head`; otherwise reads exactly the named group. With `matchCheckoutInputs`
 * the hydrator selects the newest promoted group whose sealed source cohort is
 * the checkout's pinned spine, awards, and MTA bytes, and reports a data
 * condition when none of the promoted groups matches. Never mixes groups.
 */
export async function hydrateProcurementRelease({
  sourceDir = ROOT,
  groupId = "head",
  transport,
  registryPath = DEFAULT_REGISTRY,
  now = () => Date.now(),
  appCommit = null,
  sourceKind = "origin",
  policyFor = null,
  allowStale = false,
  matchCheckoutInputs = false,
}) {
  if (!transport) throw new Error("a transport is required");
  const registry = JSON.parse(readFileSync(path.resolve(sourceDir, registryPath), "utf8"));
  const definition = resolveGroupDefinition(registry, GROUP_NAME);
  const members = definition.members;
  const policies = new Map(members.map((member) => [
    member.dataset_id,
    (policyFor || ((m) => readSourcePolicy(sourceDir, m.source_policy_id)))(member),
  ]));
  const maxAgeHours = Object.fromEntries(members.map((m) => [m.dataset_id, policies.get(m.dataset_id).hard_maximum_age_hours]));
  const { transport: counted, counter } = countingTransport(transport);
  const candidateOptions = {
    transport: counted,
    now,
    requiredMembers: members.map((m) => m.dataset_id),
    maxAgeHours,
    supportedMajors: [definition.schema_major].filter((major) => SUPPORTED_GROUP_SCHEMA_MAJORS.includes(major)),
    verifyBytes: true,
    allowStale,
  };

  let group;
  let selectedByCheckoutInputs = false;
  try {
    if (!matchCheckoutInputs) {
      const [candidate] = await resolveGroupCandidates({
        ...candidateOptions,
        pinnedGroupId: groupId === "head" ? null : groupId,
      });
      group = await candidate.open();
    } else {
      const { cohort: checkoutCohort, missing } = checkoutProcurementSourceCohort(sourceDir);
      if (!checkoutCohort) {
        throw new DataConditionError("missing_checkout_inputs", `checkout is missing procurement inputs: ${missing.join(", ")}`);
      }
      let candidateIds = null;
      let historyProblem = null;
      if (groupId === "head") {
        try {
          candidateIds = await promotedGroupIds(counted);
        } catch (error) {
          historyProblem = `the promoted group history could not be read: ${error?.message || error}`;
        }
      }
      const candidates = candidateIds
        ? await resolveGroupCandidates({ ...candidateOptions, candidateGroupIds: candidateIds })
        : await resolveGroupCandidates({
          ...candidateOptions,
          pinnedGroupId: groupId === "head" ? null : groupId,
        });
      const mismatches = [];
      for (const candidate of candidates) {
        let opened;
        try {
          opened = await candidate.open();
        } catch (error) {
          if (error instanceof ProcurementGroupError) {
            mismatches.push({ group_id: candidate.groupId, reason: `${error.code}: ${error.message}` });
            continue;
          }
          throw error;
        }
        let manifest;
        try {
          manifest = await opened.readJson(PROCUREMENT_MANIFEST_MEMBER_PATH);
        } catch (error) {
          if (error instanceof ProcurementGroupError) {
            mismatches.push({ group_id: candidate.groupId, reason: `${error.code}: ${error.message}` });
            continue;
          }
          throw error;
        }
        const comparison = sealedCohortMatchesCheckout(manifest?.source_cohort || null, checkoutCohort);
        if (comparison.reproducible) {
          group = opened;
          selectedByCheckoutInputs = true;
          break;
        }
        mismatches.push({ group_id: candidate.groupId, comparison });
      }
      if (!group) {
        const lines = ["no promoted procurement release group matches this checkout's pinned inputs"];
        if (historyProblem) lines.push(historyProblem);
        for (const row of mismatches) {
          if (row.reason) lines.push(`group ${row.group_id}: ${row.reason}`);
          else lines.push(...describeGroupReproducibility({ group_id: row.group_id, ...row.comparison }));
        }
        throw new DataConditionError("no_matching_group", lines.join("; "), { candidates: candidates.map((candidate) => candidate.groupId) });
      }
    }
  } catch (error) {
    if (error instanceof ProcurementGroupError) {
      throw new DataConditionError(CONDITION_BY_CODE[error.code] || "unavailable", error.message, { code: error.code });
    }
    throw error;
  }

  const scratch = mkdtempSync(path.join(os.tmpdir(), "cityscroll-hydrate-"));
  try {
    const written = [];
    try {
      for (const member of group.view.members) {
        const dataset = members.find((m) => m.dataset_id === member.dataset_id);
        if (!dataset) throw new DataConditionError("incomplete_group", `group has an unregistered member ${member.dataset_id}`);
        for (const file of member.files) {
          if (!isRegisteredFile(file.path, dataset.paths)) {
            throw new DataConditionError("unregistered_path", `${file.path} is not a registered path of ${member.dataset_id}`);
          }
          const bytes = await group.readBytes(file.path);
          const target = path.join(scratch, "site/data", file.path);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, bytes);
          written.push({ path: file.path, sha256: file.sha256, bytes: file.bytes, dataset_id: member.dataset_id });
        }
      }
    } catch (error) {
      if (error instanceof ProcurementGroupError) {
        throw new DataConditionError(CONDITION_BY_CODE[error.code] || "unavailable", error.message, { code: error.code });
      }
      throw error;
    }

    // Identity, schema and shard coverage against the same policy the publisher staged with.
    // When `allowStale` is enabled (stale-while-revalidate for code deploys), schema,
    // digest, and shard-coverage checks remain strictly enforced; age past hard_maximum_age_hours
    // is recorded in `stale_warnings` instead of blocking the deploy.
    const problems = [];
    const staleWarnings = [];
    for (const dataset of members) {
      const files = written
        .filter((file) => file.dataset_id === dataset.dataset_id)
        .map((file) => ({ servedPath: `data/${file.path}`, bytes: readFileSync(path.join(scratch, "site/data", file.path)) }));
      const checked = validateMemberInputs({
        rootDir: scratch, member: dataset, policy: policies.get(dataset.dataset_id), files, now: new Date(now()), allowStale,
      });
      const viewMember = group.view.members.find((m) => m.dataset_id === dataset.dataset_id);
      if (checked.vintage && viewMember && Date.parse(checked.vintage) !== Date.parse(viewMember.observed_at)) {
        checked.problems.push(`${dataset.dataset_id}: the document's ${dataset.vintage_field} does not match the group's observed_at`);
      }
      problems.push(...checked.problems);
      if (checked.staleWarnings?.length) staleWarnings.push(...checked.staleWarnings);
    }
    if (problems.length) {
      const expired = problems.some((problem) => /hard maximum/.test(problem));
      throw new DataConditionError(expired ? "expired" : "invalid_members", problems.join("; "));
    }

    // Replace only the registered paths, only after every check passed.
    for (const dataset of members) for (const registered of dataset.paths) removeRegisteredPath(sourceDir, registered);
    for (const file of written) {
      const target = path.resolve(sourceDir, "site/data", file.path);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(path.join(scratch, "site/data", file.path), target);
    }

    return {
      schema: INPUT_RECEIPT_SCHEMA,
      status: "hydrated",
      ...(staleWarnings.length ? { stale: true, stale_warnings: staleWarnings } : {}),
      group_name: GROUP_NAME,
      group_id: group.groupId,
      derivation_hash: group.derivationHash,
      schema_major: group.schemaMajor,
      producer_commit: group.view.producer_commit ?? null,
      app_commit: appCommitOf(sourceDir, appCommit),
      source: {
        kind: sourceKind,
        pinned: groupId !== "head",
        ...(selectedByCheckoutInputs ? { selection: "newest_group_matching_checkout_inputs" } : {}),
      },
      input_digest: inputDigest(written),
      members: group.view.members.map((member) => ({
        dataset_id: member.dataset_id,
        release_id: member.release_id,
        manifest_sha256: member.manifest_sha256,
        observed_at: member.observed_at,
        files: member.files.length,
        bytes: member.files.reduce((sum, file) => sum + file.bytes, 0),
      })),
      network: {
        // Counted by rail: one read-only rail to the release origin, and none to a publisher.
        release_origin_requests: counter.requests,
        publisher_acquisition_requests: 0,
      },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function dataConditionReceipt(error, { groupId, sourceKind }) {
  return {
    schema: INPUT_RECEIPT_SCHEMA,
    status: "data_condition",
    group_name: GROUP_NAME,
    requested_group: groupId,
    data_condition: error.condition,
    message: error.message.slice(0, 600),
    source: { kind: sourceKind, pinned: groupId !== "head" },
    network: { publisher_acquisition_requests: 0 },
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--disposable-tree") { out.disposableTree = true; continue; }
    if (arg === "--allow-stale") { out.allowStale = true; continue; }
    if (arg === "--match-checkout-inputs") { out.matchCheckoutInputs = true; continue; }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
    out[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    i += 1;
  }
  return out;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (!opts.disposableTree) {
    throw new Error("--disposable-tree is required: hydration replaces the registered procurement paths under <source-dir>/site/data");
  }
  const sourceDir = path.resolve(opts.sourceDir || ROOT);
  const groupId = opts.groupId || "head";
  const sourceKind = opts.storeDir ? "store" : "origin";
  const transport = opts.storeDir
    ? createStoreTransport(opts.storeDir, { channel: opts.channel || "production" })
    : createHttpGroupTransport({ origin: opts.origin || PROCUREMENT_GROUP_ORIGIN });
  const receiptPath = path.resolve(sourceDir, opts.receiptOut || DEFAULT_RECEIPT);
  const writeReceipt = (receipt) => {
    mkdirSync(path.dirname(receiptPath), { recursive: true });
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  };
  try {
    const receipt = await hydrateProcurementRelease({
      sourceDir,
      groupId,
      transport,
      sourceKind,
      appCommit: opts.appCommit || null,
      registryPath: opts.registry || DEFAULT_REGISTRY,
      // determinism-lint: allow clock the build's own instant bounds the age of the pinned group; the receipt records no clock, so one commit and group yield one receipt.
      now: opts.now ? () => Date.parse(opts.now) : () => Date.now(),
      allowStale: Boolean(opts.allowStale),
      matchCheckoutInputs: Boolean(opts.matchCheckoutInputs),
    });
    writeReceipt(receipt);
    // An installed host names a state directory; store the completed
    // hydration where the data repository's retirement evidence reads it,
    // naming the public procurement release it was delivered with.
    const explicitDir = opts.consumerReceiptsDir || null;
    if (appHydrationReceiptWanted({ explicitDir })) {
      const registry = JSON.parse(readFileSync(path.resolve(sourceDir, opts.registry || DEFAULT_REGISTRY), "utf8"));
      let publicHead;
      try {
        publicHead = await resolvePublicProcurementHead({
          transport, receipt, members: resolveGroupDefinition(registry, GROUP_NAME).members,
        });
      } catch (error) {
        console.error(`procurement group ${receipt.group_id} hydrated, but no installed App hydration receipt was stored: ${error?.message || error}`);
        process.exit(4);
      }
      const stored = storeAppHydrationReceipt(receipt, { explicitDir, publicHead });
      if (stored) console.log(`stored installed App hydration receipt ${stored.file} (sha256 ${stored.sha256}) for public procurement release ${publicHead.group_id}`);
    }
    if (receipt.stale && receipt.stale_warnings?.length) {
      console.warn(`[stale-while-revalidate] procurement group ${receipt.group_id} hydrated with stale members (code deploy decoupled from data age): ${receipt.stale_warnings.map((w) => w.message).join("; ")}`);
    }
    console.log(`procurement group ${receipt.group_id} hydrated (${receipt.members.map((m) => `${m.dataset_id}: ${m.files} files`).join(", ")}); input digest ${receipt.input_digest}`);
  } catch (error) {
    if (error instanceof DataConditionError) {
      writeReceipt(dataConditionReceipt(error, { groupId, sourceKind }));
      console.error(`procurement data condition (${error.condition}): ${error.message}`);
      process.exit(3);
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(String(error?.stack || error));
    process.exit(2);
  });
}
